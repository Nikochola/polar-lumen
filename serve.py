#!/usr/bin/env python3
"""
Polar Lumen — local LAN server with cross-device state relay.

Run:   python3 serve.py
Then:  http://<your-lan-ip>:3000/overlay   (paste into OBS Browser Source)
       http://<your-lan-ip>:3000/editor    (build the show)
       http://<your-lan-ip>:3000/operator  (run the show)

The script prints the exact URLs to use on start.

Endpoints:
  GET  /              -> lumen/editor.html
  GET  /editor        -> lumen/editor.html
  GET  /operator      -> lumen/operator.html
  GET  /overlay       -> lumen/overlay.html
  GET  /state         -> current JSON state snapshot
  POST /state         -> merge JSON body into state, broadcast to /events
  GET  /events        -> Server-Sent Events stream of state updates
"""
import http.server
import socketserver
import socket
import os
import sys
import json
import threading
import queue
import time
import urllib.parse

PORT = int(os.environ.get("PORT", "3000"))
ROOT = os.path.dirname(os.path.abspath(__file__))
PROJECTS_ROOT = os.path.join(ROOT, "projects")
DEFAULT_PROJECT = "demo"
_project_lock = threading.Lock()

ROUTES = {
    "/":               "lumen/editor.html",
    "/editor":         "lumen/editor.html",
    "/operator":       "lumen/operator.html",
    "/overlay":        "lumen/overlay.html",
    "/lumen":          "lumen/editor.html",
    "/lumen/":         "lumen/editor.html",
    "/lumen/overlay":  "lumen/overlay.html",
    "/lumen/editor":   "lumen/editor.html",
    "/lumen/operator": "lumen/operator.html",
}

# Lumen state is namespaced separately from any future server state.
_lumen_state_lock = threading.Lock()
_lumen_state = {}
_lumen_subs = []
_lumen_subs_lock = threading.Lock()


def safe_project_id(project_id):
    project_id = (project_id or DEFAULT_PROJECT).strip()
    clean = "".join(ch for ch in project_id if ch.isalnum() or ch in ("-", "_")).strip("-_")
    return clean or DEFAULT_PROJECT


def project_dir(project_id):
    return os.path.join(PROJECTS_ROOT, safe_project_id(project_id))


def project_file(project_id):
    return os.path.join(project_dir(project_id), "project.json")


def ensure_project(project_id):
    pid = safe_project_id(project_id)
    os.makedirs(project_dir(pid), exist_ok=True)
    path = project_file(pid)
    if not os.path.exists(path):
        save_project(pid, {"name": pid, "state": {}})
    return pid


def load_project(project_id):
    pid = ensure_project(project_id)
    path = project_file(pid)
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        data = {"name": pid, "state": {}}
    if not isinstance(data, dict):
        data = {"name": pid, "state": {}}
    data.setdefault("id", pid)
    data.setdefault("name", pid)
    data.setdefault("state", {})
    if not isinstance(data["state"], dict):
        data["state"] = {}
    return data


def save_project(project_id, data):
    pid = safe_project_id(project_id)
    with _project_lock:
        os.makedirs(project_dir(pid), exist_ok=True)
        payload = dict(data or {})
        payload["id"] = pid
        payload.setdefault("name", pid)
        payload.setdefault("state", {})
        tmp = project_file(pid) + "." + str(threading.get_ident()) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2, sort_keys=True)
            f.write("\n")
        os.replace(tmp, project_file(pid))
        return payload


def list_projects():
    os.makedirs(PROJECTS_ROOT, exist_ok=True)
    projects = []
    for name in sorted(os.listdir(PROJECTS_ROOT)):
        if not os.path.isfile(project_file(name)):
            continue
        data = load_project(name)
        projects.append({"id": data["id"], "name": data.get("name") or data["id"]})
    if not projects:
        data = load_project(DEFAULT_PROJECT)
        projects.append({"id": data["id"], "name": data.get("name") or data["id"]})
    return projects


def lumen_snapshot():
    with _lumen_state_lock:
        return dict(_lumen_state)


def lumen_set(payload, project_id=None):
    with _lumen_state_lock:
        before = dict(_lumen_state)
        _lumen_state.clear()
        _lumen_state.update(payload or {})
        snapshot = dict(_lumen_state)
        changed = before != snapshot
    if project_id:
        project = load_project(project_id)
        project["state"] = snapshot
        save_project(project_id, project)
    if changed:
        body = json.dumps(snapshot)
        with _lumen_subs_lock:
            dead = []
            for q in _lumen_subs:
                try: q.put_nowait(body)
                except Exception: dead.append(q)
            for q in dead:
                try: _lumen_subs.remove(q)
                except ValueError: pass
    return snapshot


def lumen_merge(payload):
    with _lumen_state_lock:
        before = dict(_lumen_state)
        _lumen_state.update(payload)
        snapshot = dict(_lumen_state)
        changed = before != snapshot
    if changed:
        body = json.dumps(snapshot)
        with _lumen_subs_lock:
            dead = []
            for q in _lumen_subs:
                try: q.put_nowait(body)
                except Exception: dead.append(q)
            for q in dead:
                try: _lumen_subs.remove(q)
                except ValueError: pass
    return snapshot

# ---------- Shared in-memory state ----------
_state_lock = threading.Lock()
_state = {}                       # last-known state dict
_subscribers = []                 # list[queue.Queue] for SSE clients
_subs_lock = threading.Lock()
NO_FANOUT_KEYS = {"heartbeat"}


def get_state_snapshot():
    with _state_lock:
        return dict(_state)


def merge_state(patch):
    with _state_lock:
        before = dict(_state)
        next_state = dict(_state)
        next_state.update(patch)
        material_keys = (set(before) | set(next_state)) - NO_FANOUT_KEYS
        changed = any(before.get(k) != next_state.get(k) for k in material_keys)
        _state.update(patch)
        snapshot = dict(_state)
    if changed:
        fanout(snapshot)
    return snapshot


def fanout(snapshot):
    payload = json.dumps(snapshot)
    with _subs_lock:
        dead = []
        for q in _subscribers:
            try:
                q.put_nowait(payload)
            except Exception:
                dead.append(q)
        for q in dead:
            try:
                _subscribers.remove(q)
            except ValueError:
                pass


def subscribe():
    q = queue.Queue(maxsize=64)
    with _subs_lock:
        _subscribers.append(q)
    return q


def unsubscribe(q):
    with _subs_lock:
        try:
            _subscribers.remove(q)
        except ValueError:
            pass


# ---------- HTTP handler ----------
class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    # Silence noisy default logging; keep one-line summary
    def log_message(self, fmt, *args):
        sys.stdout.write("  %s - %s\n" % (self.address_string(), fmt % args))

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)

        if path == "/state":
            return self._send_json(200, get_state_snapshot())

        if path == "/events":
            return self._sse_stream()

        if path == "/lumen-state":
            return self._send_json(200, lumen_snapshot())

        if path == "/lumen-projects":
            return self._send_json(200, {"projects": list_projects()})

        if path == "/lumen-project":
            project_id = safe_project_id((query.get("project") or [DEFAULT_PROJECT])[0])
            with _project_lock:
                project = load_project(project_id)
            # NOTE: we intentionally do NOT call lumen_set here. POSTs already keep
            # _lumen_state in sync with disk; calling lumen_set on a GET would
            # broadcast a (potentially older) snapshot to all SSE clients, which
            # could momentarily clobber updates that just landed in-memory.
            return self._send_json(200, project)

        if path == "/lumen-events":
            return self._sse_stream(lumen=True)

        if path == "/favicon.ico":
            self.send_response(204)
            self.send_header("Cache-Control", "max-age=86400")
            self.end_headers()
            return

        # Static routes
        clean = path.rstrip("/")
        if clean == "":
            clean = "/"
        if clean in ROUTES:
            self.path = "/" + ROUTES[clean]
        return super().do_GET()

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        if path == "/state":
            try:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                patch = json.loads(raw.decode("utf-8") or "{}")
                if not isinstance(patch, dict):
                    raise ValueError("body must be a JSON object")
            except Exception as e:
                return self._send_json(400, {"error": str(e)})
            snapshot = merge_state(patch)
            return self._send_json(200, snapshot)
        if path == "/lumen-state":
            try:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                payload = json.loads(raw.decode("utf-8") or "{}")
                if not isinstance(payload, dict):
                    raise ValueError("body must be a JSON object")
            except Exception as e:
                return self._send_json(400, {"error": str(e)})
            snapshot = lumen_merge(payload)
            return self._send_json(200, snapshot)
        if path == "/lumen-project":
            try:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                payload = json.loads(raw.decode("utf-8") or "{}")
                if not isinstance(payload, dict):
                    raise ValueError("body must be a JSON object")
            except Exception as e:
                return self._send_json(400, {"error": str(e)})
            project_id = safe_project_id((query.get("project") or [DEFAULT_PROJECT])[0])
            # Hold the project lock for the WHOLE read-merge-write-broadcast
            # sequence. Without this, two concurrent POSTs can both read the
            # pre-patch state and one's save_project overwrites the other —
            # losing a setState (e.g. a button push gets clobbered by a clock tick).
            with _project_lock:
                project = load_project(project_id)
                if "name" in payload:
                    project["name"] = str(payload["name"] or project_id)
                cur = project.get("state") or {}
                if not isinstance(cur, dict):
                    cur = {}
                if "patch" in payload and isinstance(payload["patch"], dict):
                    merged = dict(cur)
                    merged.update(payload["patch"])
                    project["state"] = merged
                else:
                    project["state"] = payload.get("state", payload)
                # Write inline (we already hold _project_lock).
                os.makedirs(project_dir(project_id), exist_ok=True)
                payload_out = dict(project)
                payload_out["id"] = project_id
                payload_out.setdefault("name", project_id)
                payload_out.setdefault("state", {})
                tmp_path = project_file(project_id) + "." + str(threading.get_ident()) + ".tmp"
                with open(tmp_path, "w", encoding="utf-8") as f:
                    json.dump(payload_out, f, indent=2, sort_keys=True)
                    f.write("\n")
                os.replace(tmp_path, project_file(project_id))
                snapshot = lumen_set(project["state"])
            return self._send_json(200, {"id": project_id, "name": project["name"], "state": snapshot})
        self.send_error(404)

    def _sse_stream(self, lumen=False):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        if lumen:
            q = queue.Queue(maxsize=64)
            with _lumen_subs_lock:
                _lumen_subs.append(q)
            try:
                initial = json.dumps(lumen_snapshot())
                self.wfile.write(("data: " + initial + "\n\n").encode("utf-8"))
                self.wfile.flush()
                while True:
                    try:
                        msg = q.get(timeout=15)
                        self.wfile.write(("data: " + msg + "\n\n").encode("utf-8"))
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b": ping\n\n"); self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                with _lumen_subs_lock:
                    try: _lumen_subs.remove(q)
                    except ValueError: pass
            return

        q = subscribe()
        # Send initial snapshot immediately
        try:
            initial = json.dumps(get_state_snapshot())
            self.wfile.write(("data: " + initial + "\n\n").encode("utf-8"))
            self.wfile.flush()
            last_ping = time.time()
            while True:
                try:
                    msg = q.get(timeout=15)
                    self.wfile.write(("data: " + msg + "\n\n").encode("utf-8"))
                    self.wfile.flush()
                except queue.Empty:
                    # Heartbeat to keep connection open
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            unsubscribe(q)

    def end_headers(self):
        # Disable caching for static assets so refreshes always pick up edits
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
    except Exception:
        ip = "127.0.0.1"
    finally:
        s.close()
    return ip


class ReusableTCP(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    ip = lan_ip()
    with ReusableTCP(("0.0.0.0", PORT), Handler) as httpd:
        print("=" * 60)
        print("  Polar Lumen graphics server running")
        print("=" * 60)
        print(f"  Editor:                   http://{ip}:{PORT}/editor")
        print(f"  Operator:                 http://{ip}:{PORT}/operator")
        print(f"  Overlay (OBS source):     http://{ip}:{PORT}/overlay")
        print(f"  (Local fallback:          http://localhost:{PORT}/operator)")
        print("=" * 60)
        print("  Same Wi-Fi only. Press Ctrl+C to stop.\n")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\n  Server stopped.")


if __name__ == "__main__":
    main()
