#!/usr/bin/python3 -I
# Adapted from Rakazo (infra/sandboxes/computer/rakazo-browser), Apache-2.0. Modified by OwnBot contributors.
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

cdp = urllib.request.build_opener(urllib.request.ProxyHandler({}))
pid, profile, url = sys.argv[1:]
# /json/new does not apply omnibox fixup. A scheme-less host opens about:blank,
# and host:port is parsed as an unknown scheme. Absolute paths are files.
lowered = url.lower()
if "://" not in url and not lowered.startswith(
    ("about:", "chrome:", "data:", "file:", "javascript:", "view-source:")
):
    url = "file://" + url if url.startswith("/") else "http://" + url
data = open("/proc/" + pid + "/cmdline", "rb").read().replace(b"\0", b" ")
if profile:
    data = data.replace(b"--user-data-dir=" + profile.encode(), b" ", 1)
key = b"--remote-debugging-port="
start = len(data)
port = None
while True:
    start = data.rfind(key, 0, start)
    if start < 0:
        break
    if start == 0 or data[start - 1:start] == b" ":
        digits = bytearray()
        index = start + len(key)
        while index < len(data) and 48 <= data[index] <= 57:
            digits.append(data[index])
            index += 1
        if digits:
            port = int(digits)
            break
if port is None:
    raise SystemExit(1)

deadline = time.monotonic() + 1.0
seen = set()
# /json/new may have created a tab even though the response was lost.
create_uncertain = False
confirm_misses = 0


def remaining():
    return deadline - time.monotonic()


def failure_reason(error):
    if isinstance(error, urllib.error.HTTPError):
        return error
    if isinstance(error, urllib.error.URLError):
        return error.reason
    return error


def read_http(path, method):
    if remaining() < 0.05:
        raise SystemExit(1)
    req = urllib.request.Request("http://127.0.0.1:" + str(port) + path, method=method)
    try:
        with cdp.open(req, timeout=min(0.5, remaining())) as resp:
            return resp.status, resp.read(1024 * 1024 + 1)
    except urllib.error.HTTPError as error:
        return error.code, b""
    except Exception as error:
        reason = failure_reason(error)
        if isinstance(reason, TimeoutError) or isinstance(error, TimeoutError):
            raise SystemExit(1)
        raise


def list_pages():
    if remaining() < 0.05:
        raise SystemExit(1)
    try:
        status, body = read_http("/json/list", "GET")
    except SystemExit:
        # A timed-out snapshot must not skip /json/new while time remains.
        if remaining() < 0.05:
            raise
        return None
    except Exception:
        return None
    if status != 200 or len(body) > 1024 * 1024:
        return None
    try:
        parsed = json.loads(body.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError):
        return None
    if not isinstance(parsed, list):
        return None
    return parsed


def url_matches(current):
    if not isinstance(current, str) or current == "":
        return False
    if current == url:
        return True
    return "://" in url and current.rstrip("/") == url.rstrip("/")


def navigation_pending(current):
    if current in (None, "", "about:blank"):
        return True
    return isinstance(current, str) and current.startswith("chrome://newtab")


def fresh_pages(pages):
    found = []
    for page in pages:
        if not isinstance(page, dict) or page.get("type") not in (None, "page"):
            continue
        ident = page.get("id")
        if not isinstance(ident, str) or ident in seen:
            continue
        found.append(page)
    return found


def remember(pages):
    global seen
    seen = set()
    for page in pages:
        if isinstance(page, dict) and isinstance(page.get("id"), str):
            seen.add(page["id"])


def open_new():
    path = "/json/new?" + urllib.parse.quote(url, safe="")
    refused = False
    rejected = False
    for method in ("PUT", "GET"):
        try:
            status, _body = read_http(path, method)
        except SystemExit:
            raise
        except Exception as error:
            reason = failure_reason(error)
            if isinstance(reason, ConnectionRefusedError):
                refused = True
                continue
            # The request may have been applied. Do not try the other verb.
            return "uncertain"
        if status == 200:
            return "ok"
        # 400/404/405 reject the verb or the endpoint and do not create a tab.
        if status in (400, 404, 405):
            rejected = True
            continue
        return "uncertain"
    if rejected and not refused:
        return "fail"
    return "retry"


while True:
    if remaining() < 0.05:
        raise SystemExit(1)
    pages = list_pages()
    if pages is not None:
        fresh = fresh_pages(pages)
        if create_uncertain and any(
            url_matches(page.get("url"))
            or (len(fresh) == 1 and navigation_pending(page.get("url")))
            for page in fresh
        ):
            raise SystemExit(0)
        if create_uncertain:
            if fresh:
                time.sleep(0.05)
                continue
            confirm_misses += 1
            if confirm_misses < 2:
                time.sleep(0.05)
                continue
            create_uncertain = False
        remember(pages)
    elif create_uncertain:
        time.sleep(0.05)
        continue
    result = open_new()
    if result == "ok":
        raise SystemExit(0)
    if result == "fail":
        raise SystemExit(1)
    if result == "uncertain":
        create_uncertain = True
        confirm_misses = 0
    time.sleep(0.05)
