"""Exercise the probe in an isolated tmux server and preserve text snapshots."""
import json
import os
import pathlib
import subprocess
import time

ROOT = pathlib.Path(os.environ.get("SESS_PROBE_RESULTS", "eval/results/tui-probe-20261201")).resolve()
SOCKET = (ROOT / "socket.txt").read_text().strip()


def tm(*args):
    result = subprocess.run(["tmux", "-L", SOCKET, *args], capture_output=True, text=True, check=True)
    return result.stdout


def events():
    return [json.loads(line) for line in (ROOT / "events.jsonl").read_text().splitlines()]


def wait(predicate, description, timeout=15):
    start = time.monotonic()
    while time.monotonic() - start < timeout:
        value = predicate()
        if value:
            return value
        time.sleep(0.03)
    raise AssertionError("Timed out: " + description)


def send(*keys):
    for key in keys:
        tm("send-keys", "-t", "probe", key)
        time.sleep(0.06)


def literal(text):
    tm("send-keys", "-t", "probe", "-l", text)


def paste(text):
    path = ROOT / "paste.txt"
    path.write_text(text)
    tm("load-buffer", str(path))
    tm("paste-buffer", "-p", "-t", "probe")


def snapshot(name):
    start = len(events())
    send("F9")
    event = wait(lambda: next((e for e in events()[start:] if e["event"] == "snapshot"), None), name)
    time.sleep(0.08)
    screen = tm("capture-pane", "-p", "-t", "probe")
    (ROOT / (name + ".txt")).write_text(screen)
    return event, screen


def has_event(name, start=0, **values):
    return next((e for e in events()[start:] if e["event"] == name and all(e.get(k) == v for k, v in values.items())), None)


checks = []


def record(name, **details):
    checks.append({"check": name, "passed": True, **details})
    (ROOT / "checks.json").write_text(json.dumps(checks, ensure_ascii=False, indent=2))
    print(name, "PASS", flush=True)


wait(lambda: has_event("worker-ready"), "worker ready")
base, screen = snapshot("01-wide")
assert "双栏" in screen and "会话 01" in screen and "消息 1" in screen
record("initial double pane", width=base["width"], height=base["height"])

send("Tab", "PageDown")
left, _ = snapshot("02-left-scrolled")
assert left["left"] > 0 and left["right"] == 0
send("Tab", "PageDown")
right, _ = snapshot("03-right-scrolled")
assert right["left"] == left["left"] and right["right"] > 0
literal("\x1b[<65;110;12M")
time.sleep(0.1)
wheel, _ = snapshot("04-right-mouse")
assert wheel["right"] > right["right"] and wheel["left"] == left["left"]
literal("\x1b[<65;12;12M")
time.sleep(0.1)
wheel_left, _ = snapshot("05-left-mouse")
assert wheel_left["left"] > wheel["left"] and wheel_left["right"] == wheel["right"]
record("independent keyboard and mouse scroll", left=wheel_left["left"], right=wheel_left["right"])

send("Escape", "Down", "Down", "Down")
selected, _ = snapshot("06-selected")
assert selected["selected"] == 3
for cols, rows in [(80, 24), (45, 16), (160, 45), (24, 8), (120, 36)]:
    start = len(events())
    tm("resize-window", "-t", "probe", "-x", str(cols), "-y", str(rows))
    wait(lambda: has_event("layout", start, width=cols), "resize " + str(cols))
    event, screen = snapshot(f"07-resize-{cols}")
    assert event["selected"] == 3 and event["width"] == cols
    assert event["narrow"] == (cols < 100)
    assert "Error" not in screen
record("resize preserves selected session", sizes=[[80, 24], [45, 16], [160, 45], [24, 8], [120, 36]])

tm("resize-window", "-t", "probe", "-x", "80", "-y", "24")
time.sleep(0.1)
send("Tab", "Enter")
detail, screen = snapshot("08-narrow-detail")
assert detail["detail"] and detail["focus"] == 2 and "消息 1" in screen
send("Escape")
back, screen = snapshot("09-narrow-return")
assert not back["detail"] and back["selected"] == 3 and "会话 04" in screen
record("narrow list/detail navigation")
tm("resize-window", "-t", "probe", "-x", "120", "-y", "36")
time.sleep(0.1)

text = "中文搜索 👩🏽‍💻 é 空格 路径 /tmp/中文"
paste(text)
wait(lambda: has_event("input", query=text), "Unicode paste")
unicode, screen = snapshot("10-unicode")
assert unicode["query"] == text
send("Left", "Left", "Left", "BSpace")
edit, _ = snapshot("11-unicode-edit")
assert edit["query"] != text
send("End", "C-u")
paste("第一行\n第二行\r\n第三行")
multi, screen = snapshot("12-multiline-paste")
assert "\n" not in multi["query"] and "\r" not in multi["query"]
record("Chinese, emoji, combining text and multiline paste", pasted=text, multilineNormalized=multi["query"])

send("End", "C-u")
paste("!busy")
wait(lambda: has_event("search-start", query="!busy"), "busy worker")
begin = time.monotonic()
send("End", "C-u")
paste("废弃的中间查询")
time.sleep(0.18)
send("End", "C-u")
paste("xmind")
wait(lambda: has_event("input", query="xmind"), "typing during search", timeout=0.5)
typed_ms = (time.monotonic() - begin) * 1000
wait(lambda: has_event("search-result", query="xmind", stale=False), "latest query applied")
busy, screen = snapshot("13-real-search")
assert busy["query"] == "xmind"
assert has_event("search-result", query="!busy", stale=True)
assert not has_event("search-start", query="废弃的中间查询")
assert "Error" not in screen
record("real search, responsive input and latest-only queue", elapsedWithIntentional180msPause=round(typed_ms, 1), maxHeartbeatGap=round(busy["maxHeartbeatGap"], 1))

start = len(events())
send("F6")
wait(lambda: has_event("child-start", start), "child startup")
child = has_event("child-start", start)
assert child["tty"] and not child["raw"] and not child["bindings"]
assert pathlib.Path(child["cwd"]).name == "工作目录 with spaces"
literal("子进程中文 👋")
send("Enter")
wait(lambda: has_event("child-line", start, line="子进程中文 👋"), "child input")
literal("exit")
send("Enter")
wait(lambda: has_event("snapshot", start, reason="after-handoff"), "return from child")
returned, screen = snapshot("14-return-from-child")
assert returned["query"] == "xmind" and returned["raw"]
record("child handoff, cwd, clean bindings and state restoration")

start = len(events())
send("F6")
wait(lambda: has_event("child-start", start), "child for interrupt")
send("C-c")
wait(lambda: has_event("snapshot", start, reason="after-handoff"), "return after child Ctrl+C")
record("child Ctrl+C preserves parent")

start = len(events())
send("F10")
wait(lambda: has_event("child-error", start), "spawn failure")
wait(lambda: has_event("snapshot", start, reason="after-handoff"), "return after spawn failure")
record("missing executable restores TUI")

snapshot("15-final")
(ROOT / "checks.json").write_text(json.dumps(checks, ensure_ascii=False, indent=2))
print("Core probe checks passed; terminal remains running for native harness checks.", flush=True)
