from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time

import pytest

from app.ai import local_server
from app.ai.errors import AITransportError
from app.ai.execution_control import ExecutionControl, ModelCancelled, current_control

SERVER = '''
import json, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
port, ready_after, busy_file = int(sys.argv[1]), float(sys.argv[2]), sys.argv[3]
started = time.time()

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        import os
        loading = self.path == "/health" and time.time() - started < ready_after
        body = [{"is_processing": os.path.exists(busy_file)}] if self.path == "/slots" else {"is_sleeping": False}
        data = json.dumps(body).encode()
        self.send_response(503 if loading else 200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass

ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
'''


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("LOOM_HOME", str(tmp_path))
    monkeypatch.setattr(local_server, "_CHECK_EVERY_SECONDS", 0.1)
    monkeypatch.setattr(local_server, "_POLL_SECONDS", 0.05)
    yield tmp_path
    local_server.stop_all()


def _configure(home, *, ready_after=0.3, idle_minutes=10.0, command=None):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    script = home / "server.py"
    script.write_text(SERVER, encoding="utf-8")
    url = f"http://127.0.0.1:{port}/v1"
    command = command or [sys.executable, str(script), str(port), str(ready_after), str(home / "busy")]
    (home / local_server.CONFIG_NAME).write_text(json.dumps(
        {"servers": [{"base_url": url, "command": command, "idle_minutes": idle_minutes}]}), encoding="utf-8")
    return url, command


def _wait_until(condition, seconds=10.0):
    end = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < end, "timed out"
        time.sleep(0.05)


def test_starts_the_server_once_and_waits_until_it_is_loaded(home):
    url, _ = _configure(home)
    local_server.ensure(url)
    process = local_server._started[url]
    assert local_server._get(url, "/health").status_code == 200
    local_server.ensure(url)
    assert local_server._started[url] is process


def test_a_connection_without_an_entry_is_left_alone(home):
    _configure(home)
    local_server.ensure("http://127.0.0.1:1/v1")
    local_server.ensure("https://api.example.com/v1")
    assert not local_server._started


def test_a_server_started_by_hand_is_used_and_never_stopped(home):
    url, command = _configure(home, ready_after=0, idle_minutes=0.002)
    own = subprocess.Popen(command)
    try:
        _wait_until(lambda: local_server._get(url, "/health") is not None)
        local_server.ensure(url)
        time.sleep(0.6)
        assert own.poll() is None and not local_server._started
    finally:
        own.kill()


def test_stops_when_idle_but_not_while_answering_and_starts_again(home):
    url, _ = _configure(home, ready_after=0, idle_minutes=0.005)
    (home / "busy").touch()
    local_server.ensure(url)
    process = local_server._started[url]
    time.sleep(1.0)
    assert process.poll() is None
    os.remove(home / "busy")
    _wait_until(lambda: process.poll() is not None)
    local_server.ensure(url)
    assert local_server._started[url] is not process and local_server._started[url].poll() is None


def test_a_server_that_dies_while_starting_is_reported(home):
    url, _ = _configure(home, command=[sys.executable, "-c", "print('no such model'); raise SystemExit(1)"])
    with pytest.raises(AITransportError, match="stopped while starting.*no such model"):
        local_server.ensure(url)


def test_stopping_the_turn_stops_the_waiting(home):
    url, _ = _configure(home, ready_after=60)
    control = ExecutionControl()
    control.cancel()
    token = current_control.set(control)
    try:
        with pytest.raises(ModelCancelled):
            local_server.ensure(url)
    finally:
        current_control.reset(token)


@pytest.mark.skipif(sys.platform != "win32", reason="job objects are Windows")
def test_the_server_ends_with_a_host_that_is_killed(home):
    url, _ = _configure(home, ready_after=0)
    host = subprocess.Popen([sys.executable, "-c",
                             "import sys,time; from app.ai import local_server as s; s.ensure(sys.argv[1]); "
                             "print('up', flush=True); time.sleep(60)", url],
                            stdout=subprocess.PIPE, text=True)
    try:
        assert host.stdout.readline().strip() == "up"
        host.kill()
        _wait_until(lambda: local_server._get(url, "/health") is None)
    finally:
        host.kill()
