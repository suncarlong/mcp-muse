#!/usr/bin/env python3
"""Deploy the council guest relay (Worker + D1) via Cloudflare API.

Modeled on the LINE relay deploy helper. Credential: CLOUDFLARE_API_TOKEN environment variable (Bearer token
for api.cloudflare.com). Optional: CLOUDFLARE_ACCOUNT_ID to pick the
account, COUNCIL_WORKER_NAME to rename the Worker/D1 (default
"council-relay").
Never prints the API token, POLL_TOKEN, or any join code.
Idempotent: reuses D1/Worker/secrets by name; keep_bindings preserves
existing Worker secrets across uploads.
"""
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.request
import uuid

API = "https://api.cloudflare.com/client/v4"
NAME = os.environ.get("COUNCIL_WORKER_NAME", "council-relay")
ROOT = os.path.dirname(os.path.abspath(__file__))
WORKER_JS = os.path.join(ROOT, "..", "relay", "worker.js")
SCHEMA = os.path.join(ROOT, "..", "relay", "schema.sql")
SECRET_DIR = os.path.join(ROOT, ".secrets")
POLL_FILE = os.path.join(SECRET_DIR, "poll_token")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


OPENER = urllib.request.build_opener(NoRedirect())


def api(method, path, body=None, content_type="application/json"):
    data = None
    headers = {}
    if body is not None:
        data = body if isinstance(body, (bytes, bytearray)) else json.dumps(body).encode()
        headers["Content-Type"] = content_type
    api_token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    if not api_token:
        raise RuntimeError("CLOUDFLARE_API_TOKEN environment variable is required")
    headers["Authorization"] = f"Bearer {api_token}"
    req = urllib.request.Request(API + path, data=data, method=method, headers=headers)
    try:
        with OPENER.open(req, timeout=60) as resp:
            return resp.status, json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        try:
            payload = json.loads(e.read().decode() or "{}")
        except Exception:
            payload = {}
        errs = payload.get("errors") or []
        msg = "; ".join(f"{x.get('code')}: {x.get('message')}" for x in errs) or e.reason
        raise RuntimeError(f"{method} {path} -> HTTP {e.code}: {msg}") from None


def result(method, path, body=None, content_type="application/json"):
    _, payload = api(method, path, body, content_type)
    if isinstance(payload, dict) and payload.get("success") is False:
        errs = payload.get("errors") or []
        raise RuntimeError(f"{method} {path} failed: {errs}")
    return payload.get("result") if isinstance(payload, dict) else payload


def secret_names(acct):
    """Names only — secret values are never read or printed."""
    secs = result("GET", f"/accounts/{acct}/workers/scripts/{NAME}/secrets") or []
    return {s.get("name") for s in secs if s.get("name")}


def main():
    acct_env = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    if acct_env:
        accounts = [{"id": acct_env, "name": "(from CLOUDFLARE_ACCOUNT_ID)"}]
    else:
        accounts = result("GET", "/accounts")
    if not accounts:
        raise RuntimeError("GET /accounts returned no accounts")
    if len(accounts) > 1:
        names = [a.get("name") for a in accounts]
        raise RuntimeError(f"multiple accounts visible {names}; refusing to guess")
    acct = accounts[0]["id"]
    print(f"account: {accounts[0].get('name')} (id masked …{acct[-4:]})")

    # --- D1: reuse or create ---
    dbs = result("GET", f"/accounts/{acct}/d1/database?per_page=100") or []
    db = next((d for d in dbs if d.get("name") == NAME), None)
    if db:
        print(f"D1: reusing existing {NAME}")
    else:
        try:
            db = result("POST", f"/accounts/{acct}/d1/database", {"name": NAME})
            print(f"D1: created {NAME}")
        except RuntimeError:
            dbs = result("GET", f"/accounts/{acct}/d1/database?per_page=100") or []
            db = next((d for d in dbs if d.get("name") == NAME), None)
            if not db:
                raise
            print(f"D1: found {NAME} after create error, reusing")
    db_id = db["uuid"]

    # --- schema (idempotent CREATE IF NOT EXISTS) ---
    sql = open(SCHEMA).read()
    no_comments = "\n".join(ln.split("--")[0] for ln in sql.splitlines())
    clean = [s.strip() for s in no_comments.split(";") if "CREATE" in s.upper()]
    for stmt in clean:
        result("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": stmt})
    print(f"D1 schema: {len(clean)} statements applied")
    # Seat persistence + meeting binding on pre-existing entries tables.
    for column in ("guest_hash", "meeting_id", "stance", "condition"):
        try:
            result("POST", f"/accounts/{acct}/d1/database/{db_id}/query",
                   {"sql": f"ALTER TABLE entries ADD COLUMN {column} TEXT"})
            print(f"D1 migration: entries.{column} added")
        except RuntimeError as e:
            if "duplicate column" in str(e).lower():
                print(f"D1 migration: entries.{column} already present")
            else:
                raise

    # --- existing worker / secrets before upload ---
    scripts = result("GET", f"/accounts/{acct}/workers/scripts") or []
    existed = any(s.get("id") == NAME for s in scripts)
    print(f"Worker: {'reusing/updating existing' if existed else 'new'} {NAME}")
    secrets_before = secret_names(acct) if existed else set()
    print(f"Worker secrets before upload (names only): {sorted(secrets_before)}")

    # --- upload worker (multipart, keep_bindings mandatory) ---
    code = open(WORKER_JS, "rb").read()
    metadata = {
        "main_module": "worker.js",
        "compatibility_date": "2026-12-01",
        "bindings": [{"type": "d1", "name": "DB", "database_id": db_id}],
        "keep_bindings": ["secret_text", "secret_key"],
    }
    boundary = "----council" + uuid.uuid4().hex
    parts = [
        (f"--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\n"
         f"Content-Type: application/json\r\n\r\n{json.dumps(metadata)}\r\n").encode(),
        (f"--{boundary}\r\nContent-Disposition: form-data; name=\"worker.js\"; "
         f"filename=\"worker.js\"\r\nContent-Type: application/javascript+module\r\n\r\n").encode()
        + code + b"\r\n",
        f"--{boundary}--\r\n".encode(),
    ]
    result("PUT", f"/accounts/{acct}/workers/scripts/{NAME}",
           b"".join(parts), f"multipart/form-data; boundary={boundary}")
    print("Worker: script uploaded with D1 binding (keep_bindings)")

    # --- POLL_TOKEN secret (reuse local copy if present) ---
    os.makedirs(SECRET_DIR, exist_ok=True)
    os.chmod(SECRET_DIR, 0o700)
    poll = open(POLL_FILE).read().strip() if os.path.exists(POLL_FILE) else ""
    if len(poll) < 32:
        poll = secrets.token_urlsafe(48)
        fd = os.open(POLL_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(poll + "\n")
        print("POLL_TOKEN: generated and stored locally (600)")
    else:
        print("POLL_TOKEN: reusing stored local copy")
    os.chmod(POLL_FILE, 0o600)
    result("PUT", f"/accounts/{acct}/workers/scripts/{NAME}/secrets",
           {"name": "POLL_TOKEN", "text": poll, "type": "secret_text"})
    print("Worker secret POLL_TOKEN: set")
    names = secret_names(acct)
    print(f"Worker secrets present (names only): {sorted(names)}")
    missing = sorted(({"POLL_TOKEN"} | secrets_before) - names)
    if missing:
        raise RuntimeError(f"Worker secrets missing after deploy: {missing}. "
                           "Deployment NOT complete.")

    # --- workers.dev subdomain (already registered for this account) ---
    sub = result("GET", f"/accounts/{acct}/workers/subdomain") or {}
    subdomain = sub.get("subdomain")
    if not subdomain:
        raise RuntimeError("no workers.dev subdomain on account; refusing to guess")
    result("POST", f"/accounts/{acct}/workers/scripts/{NAME}/subdomain",
           {"enabled": True})
    url = f"https://{NAME}.{subdomain}.workers.dev"
    print(f"workers.dev: enabled -> {url}")

    # --- cron cleanup of acked entries ---
    result("PUT", f"/accounts/{acct}/workers/scripts/{NAME}/schedules",
           [{"cron": "23 3 * * *"}])
    print("cron: 23 3 * * * set")

    # --- verify live ---
    def call(method, path, headers=None, data=None):
        hdrs = {"User-Agent": "council-relay-deploy/1.0"}
        hdrs.update(headers or {})
        req = urllib.request.Request(url + path, data=data, method=method,
                                     headers=hdrs)
        try:
            with OPENER.open(req, timeout=30) as resp:
                return resp.status, resp.read().decode(errors="replace")
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(errors="replace")
        except Exception as e:
            return 0, f"{type(e).__name__}: {e}"

    health = None
    for _ in range(12):
        code_s, body_s = call("GET", "/health", {"Authorization": f"Bearer {poll}"})
        if code_s == 200:
            health = (code_s, body_s)
            break
        time.sleep(5)
    if not health:
        raise RuntimeError(f"/health did not return 200 after retries "
                           f"(last {code_s}: {body_s[:200]})")
    print(f"verify /health with token: {health[0]} {health[1][:200]}")

    code_s, _ = call("GET", "/health")
    print(f"verify /health without token: {code_s} (expect 401)")
    if code_s != 401:
        raise RuntimeError(f"/health without token returned {code_s}, expected 401")

    code_s, body_s = 0, ""
    for _ in range(6):
        code_s, body_s = call("GET", "/")
        if code_s == 200 and "議會來賓席" in body_s:
            break
        time.sleep(3)
    print(f"verify guest page: {code_s} (expect 200, 議會來賓席: {'議會來賓席' in body_s})")
    if code_s != 200 or "議會來賓席" not in body_s:
        raise RuntimeError("guest page check failed")

    fake = json.dumps({
        "dedupeKey": str(uuid.uuid4()), "kind": "seat",
        "actorName": "deploy-check", "inviteCode": "fake-" + uuid.uuid4().hex,
    }).encode()
    code_s, _ = call("POST", "/entry", {"Content-Type": "application/json"}, fake)
    print(f"verify /entry fake invite code: {code_s} (expect 403)")
    if code_s != 403:
        raise RuntimeError(f"/entry fake invite code returned {code_s}, expected 403")

    print(json.dumps({"worker_url": url}))


if __name__ == "__main__":
    main()
