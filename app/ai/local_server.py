"""Start a model server on this computer when a request needs it, and stop it once nobody does.

``local-servers.json`` in the Loom home says how; a connection without an entry there is left alone::

    {"servers": [{"base_url": "http://127.0.0.1:18981/v1", "command": ["C:/llm/llama-server.exe", "..."],
                  "cwd": "C:/llm", "path": [], "prepare": [], "idle_minutes": 10}]}

Only a server started here is ever stopped: one the person started by hand is used and left running. On Windows
the server belongs to a job object, so it also ends with the Host, however the Host ends.
"""

from __future__ import annotations

import atexit
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from .errors import AITransportError
from .execution_control import check_cancelled
from .model_store import _default_home

CONFIG_NAME = "local-servers.json"
_LOAD_TIMEOUT_SECONDS = 240.0
_CHECK_EVERY_SECONDS = 15.0
_POLL_SECONDS = 0.5
_DEFAULT_IDLE_MINUTES = 10.0
_LOOPBACK = frozenset({"127.0.0.1", "localhost", "::1"})

_lock = threading.Lock()
_started: dict[str, subprocess.Popen] = {}


def _entry_for(base_url: str) -> dict | None:
    if (urlsplit(base_url).hostname or "") not in _LOOPBACK:
        return None
    try:
        document = json.loads((_default_home() / CONFIG_NAME).read_text(encoding="utf-8-sig"))
        wanted = base_url.rstrip("/")
        return next((entry for entry in document["servers"]
                     if str(entry["base_url"]).rstrip("/") == wanted and entry["command"]), None)
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _get(base_url: str, path: str) -> httpx.Response | None:
    parts = urlsplit(base_url)
    try:
        # Never through a proxy: the server is on this computer.
        with httpx.Client(trust_env=False, timeout=3.0) as client:
            return client.get(f"{parts.scheme}://{parts.netloc}{path}")
    except httpx.HTTPError:
        return None


def _state_file(base_url: str, suffix: str) -> Path:
    folder = _default_home() / "local-servers"
    folder.mkdir(parents=True, exist_ok=True)
    return folder / f"{urlsplit(base_url).port or 80}.{suffix}"


def _touch(base_url: str) -> None:
    """Every Host says here that it is using the server, so the one that owns it does not stop it early."""

    try:
        _state_file(base_url, "lease").write_text(str(os.getpid()), encoding="ascii")
    except OSError:
        pass


def ensure(base_url: str) -> None:
    """Return once the server behind ``base_url`` can take a request, starting it first if need be."""

    entry = _entry_for(base_url)
    if entry is None:
        return
    _touch(base_url)
    deadline = time.monotonic() + _LOAD_TIMEOUT_SECONDS
    launched = False
    while True:
        answer = _get(base_url, "/health")
        if answer is not None and answer.status_code != 503:  # 503 is "still loading"
            return
        check_cancelled()
        if answer is None:
            with _lock:
                process = _started.get(base_url)
                if process is None or process.poll() is not None:
                    if launched:
                        raise AITransportError(f"The local model server stopped while starting. {_log_tail(base_url)}",
                                               retryable=False)
                    _started[base_url] = _launch(base_url, entry)
                    launched = True
        if time.monotonic() > deadline:
            raise AITransportError(f"The local model server did not become ready. {_log_tail(base_url)}",
                                   retryable=False)
        time.sleep(_POLL_SECONDS)


def _log_tail(base_url: str) -> str:
    log = _state_file(base_url, "log")
    try:
        lines = log.read_text(encoding="utf-8", errors="replace").strip().splitlines()
    except OSError:
        lines = []
    return f"Log: {log}" + (f" (last line: {lines[-1][:200]})" if lines else "")


def _launch(base_url: str, entry: dict) -> subprocess.Popen:
    env = dict(os.environ)
    extra = [str(folder) for folder in entry.get("path") or []]
    if extra:
        env["PATH"] = os.pathsep.join([*extra, env.get("PATH", "")])
    options = {"cwd": entry.get("cwd") or None, "env": env, "stdin": subprocess.DEVNULL,
               "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    try:
        if entry.get("prepare"):
            subprocess.run(list(entry["prepare"]), check=False, timeout=30, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, **options)
        with _state_file(base_url, "log").open("wb") as log:
            process = subprocess.Popen(list(entry["command"]), stdout=log, stderr=subprocess.STDOUT, **options)
    except (OSError, subprocess.SubprocessError) as exc:
        raise AITransportError(f"The local model server could not be started: {exc}", retryable=False) from exc
    _end_with_this_process(process)
    idle = float(entry.get("idle_minutes") or _DEFAULT_IDLE_MINUTES) * 60
    threading.Thread(target=_stop_when_idle, args=(base_url, process, idle), daemon=True,
                     name="loom-local-model-idle").start()
    return process


def _stop_when_idle(base_url: str, process: subprocess.Popen, idle_seconds: float) -> None:
    while process.poll() is None:
        time.sleep(min(_CHECK_EVERY_SECONDS, idle_seconds / 2))
        try:
            unused = time.time() - _state_file(base_url, "lease").stat().st_mtime
        except OSError:
            unused = idle_seconds
        if unused < idle_seconds:
            continue
        with _lock:
            if _busy(base_url):  # a long answer, or someone using the server's own page
                _touch(base_url)
                continue
            _stop(process)


def _busy(base_url: str) -> bool:
    # /slots wakes a sleeping llama-server, /props does not; a sleeping one is not working.
    props = _get(base_url, "/props")
    try:
        if props is not None and props.json().get("is_sleeping"):
            return False
        slots = _get(base_url, "/slots")
        return slots is not None and any(slot.get("is_processing") for slot in slots.json())
    except (ValueError, AttributeError, TypeError):
        return False


def _stop(process: subprocess.Popen) -> None:
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()


@atexit.register
def stop_all() -> None:
    for process in list(_started.values()):
        _stop(process)
    _started.clear()


_job = None


def _end_with_this_process(process: subprocess.Popen) -> None:
    """Windows closes a job's last handle when the Host dies by any means, and kills what is in the job."""

    global _job
    if sys.platform != "win32":
        return
    import ctypes
    from ctypes import wintypes

    class Basic(ctypes.Structure):
        _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64), ("flags", wintypes.DWORD),
                    ("min_set", ctypes.c_size_t), ("max_set", ctypes.c_size_t), ("active", wintypes.DWORD),
                    ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD), ("scheduling", wintypes.DWORD)]

    class Extended(ctypes.Structure):
        _fields_ = [("basic", Basic), ("io", ctypes.c_uint64 * 6), ("process_memory", ctypes.c_size_t),
                    ("job_memory", ctypes.c_size_t), ("peak_process", ctypes.c_size_t),
                    ("peak_job", ctypes.c_size_t)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    if _job is None:
        job = kernel.CreateJobObjectW(None, None)
        limits = Extended()
        limits.basic.flags = 0x2000  # kill on job close
        if not job or not kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            return
        _job = job
    kernel.AssignProcessToJobObject(_job, int(process._handle))
