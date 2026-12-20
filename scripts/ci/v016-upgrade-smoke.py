"""Smoke test packaged upgrades via the actual desktop UI on a disposable X display."""
import contextlib
import csv
import io
from pathlib import Path
import subprocess as sp
import sys
import time

base = Path(sys.argv[1])
title = "Upgrade smoke note"
old_body = "Saved by Tessera 0.1.5"
new_body = "edited by Tessera 0.1.6"
shot = base / "screen.png"
last = []


def cmd(*args):
    return sp.check_output(args, text=True)


def ocr():
    global last
    cmd("import", "-window", "root", str(shot))
    data = cmd("tesseract", str(shot), "stdout", "--psm", "11", "tsv")
    lines = {}
    for w in csv.DictReader(io.StringIO(data), delimiter="\t"):
        text = w["text"].strip()
        if text:
            k = tuple(w[n] for n in ("block_num", "par_num", "line_num"))
            lines.setdefault(k, []).append((text, int(w["left"]), int(w["top"]), int(w["width"]), int(w["height"])))
    last = []
    for words in lines.values():
        text = " ".join(w[0] for w in words)
        left = min(w[1] for w in words)
        right = max(w[1] + w[3] for w in words)
        top = min(w[2] for w in words)
        bottom = max(w[2] + w[4] for w in words)
        last.append((text, (left + right) // 2, (top + bottom) // 2))
    return last


def locate(text, limit=30, optional=False):
    needle = text.casefold()
    until = time.monotonic() + limit
    while time.monotonic() < until:
        for seen, x, y in ocr():
            if needle in seen.casefold():
                return x, y
        time.sleep(0.55)
    if optional:
        return None
    raise RuntimeError(f"Could not see {text!r}. On-screen text: {[line[0] for line in last]}")


def click(text):
    x, y = locate(text)
    cmd("xdotool", "mousemove", str(x), str(y), "click", "1")


def key(*keys):
    cmd("xdotool", "key", "--clearmodifiers", *keys)


def type_text(text):
    cmd("xdotool", "type", "--clearmodifiers", "--delay", "45", text)


@contextlib.contextmanager
def app(version):
    with (base / f"{version}.log").open("a") as log:
        proc = sp.Popen([str(base / version / "usr/bin/tessera-desktop")], stdout=log, stderr=sp.STDOUT)
        try:
            until = time.monotonic() + 30
            while time.monotonic() < until:
                if proc.poll() is not None:
                    raise RuntimeError(f"{version} exited before creating a window: {(base / (version + '.log')).read_text()[-2000:]}")
                try:
                    win = cmd("xdotool", "search", "--onlyvisible", "--pid", str(proc.pid)).splitlines()[-1]
                    cmd("xdotool", "windowactivate", "--sync", win)
                    break
                except (sp.CalledProcessError, IndexError):
                    time.sleep(0.35)
            else:
                raise RuntimeError(f"{version} made no visible app window")
            yield
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except sp.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def open_note(expected):
    if locate(expected, limit=5, optional=True):
        return
    click(title)
    locate(expected)


wm = sp.Popen(["openbox"], stdout=sp.DEVNULL, stderr=sp.DEVNULL)
try:
    with app("v015"):
        # The submit label is white-on-filled color and OCR missed it. Submit the real form
        # by pressing Enter in the recognized workspace-name input.
        click("My workspace")
        key("Return")
        locate("New page")
        key("ctrl+n")
        time.sleep(1.5)
        type_text(title)
        key("Return")
        type_text(old_body)
        locate(old_body)
        time.sleep(2)
    assert any((base / "home").rglob("tessera.db")), "v0.1.5 did not create an on-disk workspace"
    print("v0.1.5 created and saved a real local note", flush=True)

    with app("v016"):
        open_note(old_body)
        click(old_body)
        key("End")
        type_text(" and " + new_body)
        locate(new_body)
        time.sleep(2)

    with app("v016"):
        open_note(new_body)
        locate(old_body)
    print("v0.1.6 opened the old note; the edit survived a restart", flush=True)
finally:
    wm.terminate()
    wm.wait(timeout=5)
