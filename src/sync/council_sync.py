#!/usr/bin/env python3
"""Sync helper for the council guest relay (VM/agent side).

Commands:
  begin [--force]                 cadence gate + overlap lock (see below);
                                  --force = meeting just started, sync now
  end <token>                     release the sync lock from begin
  pull [--cursor N] [--limit N]   print unacked guest entries as JSON
  ack <ids...>                    mark entries applied (seq or dedupe key)
  push-state <file.json>          upload board snapshot JSON
  set-config <meetingId> <joinCode>
  health

Reads the POLL_TOKEN from the COUNCIL_POLL_TOKEN environment
variable, or from .secrets/poll_token next to this script.
Never prints the token or the join code. Base URL overridable via
COUNCIL_RELAY_URL for local testing.
"""
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.request

BASE = os.environ.get(
    "COUNCIL_RELAY_URL", "https://<your-worker>.workers.dev"
).rstrip("/")
HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN_FILE = os.path.join(HERE, ".secrets", "poll_token")
UA = "council-relay-sync/1.0"
# Sync cadence + overlap lock. Meeting started = pull; idle = no pull:
# discussing/voting gate 30s, lobby (waiting for guests) 1min,
# closed/no meeting: do not pull at all -- only one new-meeting check
# every 10min in case the start-of-meeting kick was missed (the
# workspace also kicks one sync via begin --force when a session is
# opened and when discussion is confirmed started). begin takes a
# lock file (TTL 150s) so two sync runs never overlap; end releases
# it. Stale locks expire.
LOCK_FILE = os.path.join(HERE, ".sync-lock.json")
STATE_FILE = os.path.join(HERE, ".sync-state.json")
SNAPSHOT_FILE = os.path.join(HERE, "last-board-snapshot.json")
LOCK_TTL_SEC = 150
ACTIVE_GAP_SEC = 25
LOBBY_GAP_SEC = 55
NEW_MEETING_CHECK_SEC = 600


def _read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _write_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def begin(force=False):
    # Forced runs (session opened / code rotated / discussion started)
    # must not give up just because another sync holds the lock: the
    # cadence gate may not check again for up to 10 minutes when idle,
    # and until set-config lands the guest page rejects the new code.
    # Wait for the lock (TTL 150s) to clear, up to ~170s, then proceed.
    deadline = time.time() + LOCK_TTL_SEC + 20
    while True:
        now = time.time()
        lock = _read_json(LOCK_FILE)
        if lock.get("until", 0) <= now:
            break
        if force and now < deadline:
            time.sleep(min(5, lock["until"] - now))
            continue
        print(json.dumps({"due": False, "locked": True,
                          "waitSec": int(lock["until"] - now)}))
        return
    phase = _read_json(SNAPSHOT_FILE).get("phase", "")
    state = _read_json(STATE_FILE)
    last = state.get("lastRunAt", 0)
    if not force:
        if phase in ("discussing", "voting"):
            gap = ACTIVE_GAP_SEC
        elif phase == "locked":
            gap = LOBBY_GAP_SEC
        else:
            # No meeting running (closed/unknown): do not pull. Only a
            # 10-minute new-meeting check, in case the kick was missed.
            gap = NEW_MEETING_CHECK_SEC
        if last and now - last < gap:
            print(json.dumps({"due": False, "locked": False, "phase": phase,
                              "idle": phase not in ("discussing", "voting", "locked"),
                              "waitSec": int(gap - (now - last))}))
            return
    token = secrets.token_hex(8)
    _write_json(LOCK_FILE, {"token": token, "until": now + LOCK_TTL_SEC})
    _write_json(STATE_FILE, {"lastRunAt": now, "phase": phase})
    print(json.dumps({"due": True, "locked": False, "phase": phase,
                      "forced": force, "token": token}))


def end(token):
    lock = _read_json(LOCK_FILE)
    if lock.get("token") == token:
        try:
            os.remove(LOCK_FILE)
        except OSError:
            pass
        print(json.dumps({"ok": True, "released": True}))
    else:
        print(json.dumps({"ok": True, "released": False}))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


OPENER = urllib.request.build_opener(NoRedirect())


def token():
    env_value = os.environ.get("COUNCIL_POLL_TOKEN", "").strip()
    if env_value:
        return env_value
    try:
        value = open(TOKEN_FILE).read().strip()
    except OSError:
        raise SystemExit(f"poll token not found at {TOKEN_FILE}; run deploy.py first")
    if len(value) < 32:
        raise SystemExit("poll token file looks invalid; run deploy.py")
    return value


def call(method, path, body=None):
    """One logical request; transient disconnects/5xx retry with backoff."""
    data = json.dumps(body).encode() if body is not None else None
    last = None
    for attempt in range(4):
        headers = {
            "User-Agent": UA,
            "Connection": "close",
            "Authorization": f"Bearer {token()}",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(BASE + path, data=data, method=method,
                                     headers=headers)
        try:
            with OPENER.open(req, timeout=30) as resp:
                return resp.status, json.loads(resp.read().decode() or "{}")
        except urllib.error.HTTPError as e:
            payload = e.read().decode(errors="replace")
            if e.code in (502, 503, 504) and attempt < 3:
                last = f"HTTP {e.code}"
                time.sleep(1.5 * (attempt + 1))
                continue
            raise SystemExit(f"{method} {path} -> HTTP {e.code}: {payload[:300]}")
        except (urllib.error.URLError, ConnectionError, TimeoutError) as e:
            last = f"{type(e).__name__}: {e}"
            if attempt < 3:
                time.sleep(1.5 * (attempt + 1))
                continue
            raise SystemExit(f"{method} {path} failed after retries: {last}")
    raise SystemExit(f"{method} {path} failed: {last}")


def main(argv):
    if not argv:
        raise SystemExit(__doc__)
    cmd, args = argv[0], argv[1:]
    if cmd == "begin":
        begin(force="--force" in args)
    elif cmd == "end":
        if len(args) != 1:
            raise SystemExit("end requires <token>")
        end(args[0])
    elif cmd == "pull":
        cursor, limit = "0", None
        it = iter(range(len(args)))
        for i in it:
            if args[i] == "--cursor" and i + 1 < len(args):
                cursor = args[i + 1]
            elif args[i] == "--limit" and i + 1 < len(args):
                limit = args[i + 1]
        path = f"/pull?cursor={cursor}" + (f"&limit={limit}" if limit else "")
        _, payload = call("GET", path)
        print(json.dumps(payload, ensure_ascii=False))
    elif cmd == "ack":
        if not args:
            raise SystemExit("ack requires at least one id")
        ids = [int(a) if a.isdigit() else a for a in args]
        _, payload = call("POST", "/ack", {"ids": ids})
        print(json.dumps(payload, ensure_ascii=False))
    elif cmd == "push-state":
        if len(args) != 1:
            raise SystemExit("push-state requires <file.json>")
        with open(args[0]) as f:
            state = json.load(f)
        _, payload = call("POST", "/state", {"state": state})
        print(json.dumps(payload, ensure_ascii=False))
    elif cmd == "set-config":
        if len(args) != 2:
            raise SystemExit("set-config requires <meetingId> <joinCode>")
        meeting_id, join_code = args  # join code is never printed or logged
        _, payload = call("POST", "/config",
                          {"meetingId": meeting_id, "joinCode": join_code})
        print(json.dumps({"ok": payload.get("ok"), "meetingId": meeting_id},
                         ensure_ascii=False))
    elif cmd == "health":
        _, payload = call("GET", "/health")
        print(json.dumps(payload, ensure_ascii=False))
    else:
        raise SystemExit(f"unknown command: {cmd}\n{__doc__}")


if __name__ == "__main__":
    main(sys.argv[1:])
