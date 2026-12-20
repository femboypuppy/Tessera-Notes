"""Smoke test packaged Tessera builds in a temporary XDG profile."""
import contextlib
import json
from pathlib import Path
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = Path(sys.argv[1])
ELEMENT = "element-6066-11e4-a52e-4f735466cecf"
PORT = 4445
TITLE = "Upgrade smoke note"
WORKSPACE = "Upgrade smoke workspace"
OLD = "Saved by Tessera 0.1.5"
NEW = " and edited by Tessera 0.1.6"
EDITOR = 'main [contenteditable="true"]'
TITLE_FIELD = '[aria-label="Page title"]'


def api(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        f"http://127.0.0.1:{PORT}{path}", data=data,
        headers={"Content-Type": "application/json"}, method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.load(res)["value"]
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"{method} {path}: {error.read().decode()}") from error


def wait_for(fn, label, timeout=35):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            result = fn()
        except (urllib.error.URLError, ConnectionError):
            result = None
        if result:
            return result
        time.sleep(0.35)
    raise RuntimeError(f"Timed out: {label}")


@contextlib.contextmanager
def app(version):
    with (BASE / f"{version}-driver.log").open("a") as log:
        driver = subprocess.Popen(
            ["WebKitWebDriver", f"--port={PORT}"],
            stdout=log, stderr=subprocess.STDOUT,
        )
        sid = None
        try:
            wait_for(lambda: api("GET", "/status"), "WebDriver startup")
            session = api("POST", "/session", {"capabilities": {"alwaysMatch": {
                "webkitgtk:browserOptions": {
                    "binary": str(BASE / version / "usr/bin/tessera-desktop"),
                    "args": [],
                },
            }}})
            sid = "/session/" + session["sessionId"]
            yield sid
        finally:
            try:
                if sid:
                    api("DELETE", sid)
            finally:
                driver.terminate()
                try:
                    driver.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    driver.kill()
                    driver.wait()


def js(sid, src, *args):
    return api("POST", sid + "/execute/sync", {"script": src, "args": args})


def element(sid, selector):
    return wait_for(
        lambda: next(iter(api("POST", sid + "/elements", {
            "using": "css selector", "value": selector,
        })), None),
        selector,
    )


def click_text(sid, options, label):
    path = """
        return [...document.querySelectorAll(arguments[0])].some(e => {
            if (!e.getClientRects().length || e.disabled) return false;
            const label = e.cloneNode(true);
            label.querySelectorAll('[aria-hidden="true"]').forEach(node => node.remove());
            if (e.getAttribute('aria-label') !== arguments[1] &&
                label.textContent.trim() !== arguments[1] &&
                e.getAttribute('title') !== arguments[1]) return false;
            e.click();
            return true;
        });
    """
    wait_for(lambda: js(sid, path, options, label), label)


def keys(sid, node, text):
    api("POST", sid + "/element/" + node[ELEMENT] + "/value", {
        "text": text, "value": list(text),
    })


def note(sid, text):
    click_text(sid, '[role="treeitem"], [role="treeitem"] button, [role="treeitem"] a', TITLE)
    wait_for(
        lambda: js(sid, "return [...document.querySelectorAll(arguments[0])].some(e => e.textContent.includes(arguments[1]));", EDITOR, text),
        text,
    )


with app("v015") as sid:
    wait_for(lambda: js(sid, "return document.readyState === 'complete';"), "first app page")
    workspace = element(sid, "main form input")
    api("POST", sid + "/element/" + workspace[ELEMENT] + "/clear", {})
    keys(sid, workspace, WORKSPACE)
    click_text(sid, "button", "Create an empty workspace")
    click_text(sid, "nav button", "New page")
    title = element(sid, TITLE_FIELD)
    keys(sid, title, TITLE + "\ue007")
    keys(sid, element(sid, EDITOR), OLD)
    wait_for(lambda: js(sid, "return document.querySelector(arguments[0])?.textContent.includes(arguments[1]);", EDITOR, OLD), "old note editor")
    time.sleep(2)

assert any((BASE / "home").rglob("tessera.db")), "v0.1.5 did not create an on-disk workspace"
print("v0.1.5 created and saved a real local note", flush=True)

with app("v016") as sid:
    note(sid, OLD)
    keys(sid, element(sid, EDITOR), "\ue010" + NEW)
    wait_for(lambda: js(sid, "return document.querySelector(arguments[0])?.textContent.includes(arguments[1]);", EDITOR, OLD + NEW), "new note editor")
    time.sleep(2)

with app("v016") as sid:
    note(sid, OLD + NEW)

print("v0.1.6 opened the old note; the edit survived a restart", flush=True)
