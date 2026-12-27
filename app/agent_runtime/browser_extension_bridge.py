from __future__ import annotations

import base64
import hmac
import json
import os
import secrets
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit
from urllib.error import HTTPError, URLError
from urllib.request import OpenerDirector, ProxyHandler, Request, build_opener

from .browser_diagnostics import BrowserDiagnosticLog, summarize_bridge_args, summarize_browser_state_payload
from .browser_session import (
    BrowserError,
    BrowserLaunchOptions,
    BrowserPageState,
    BrowserTextNotFoundError,
)


DEFAULT_EXTENSION_HOST = "127.0.0.1"
DEFAULT_EXTENSION_PORT = 39222
# How often a command still waiting re-checks whether anything is there to
# collect it. Short enough that giving up early is actually early, long enough
# not to spin.
_TIMEOUT_POLL_INTERVAL_SECONDS = 1.0
# Slack on top of poll_timeout before silence counts as "no reader". The
# extension re-polls the moment each poll returns, so one missed window is
# already generous.
_POLL_SILENCE_GRACE_SECONDS = 5.0


def _runtime_home() -> Path:
    configured = str(os.environ.get("LOOM_HOME") or "").strip()
    return Path(configured).expanduser().resolve() if configured else (Path.home() / ".loom").resolve()


def _load_or_create_install_token() -> str:
    """Return a stable per-install credential without exposing it in status."""

    target = _runtime_home() / "browser" / "current-tab-bridge.token"
    try:
        value = target.read_text(encoding="utf-8").strip()
        if len(value) >= 32:
            return value
    except OSError:
        pass
    target.parent.mkdir(parents=True, exist_ok=True)
    value = secrets.token_urlsafe(48)
    temporary = target.with_suffix(f".tmp-{os.getpid()}-{threading.get_ident()}")
    temporary.write_text(value, encoding="utf-8")
    try:
        os.chmod(temporary, 0o600)
    except OSError:
        pass
    try:
        os.replace(temporary, target)
    except OSError:
        try:
            temporary.unlink()
        except OSError:
            pass
        existing = target.read_text(encoding="utf-8").strip()
        if len(existing) < 32:
            raise ValueError("stored browser extension bridge token is invalid")
        return existing
    return value


class _BridgeServer(ThreadingHTTPServer):
    """Loopback job server that refuses to share its port on Windows.

    Windows SO_REUSEADDR is not the POSIX one: it lets a second socket bind a port
    another socket is already listening on. Two Loom instances - a checkout and the
    installed build - therefore both "started" the bridge, the extension long-polled
    into whichever one Windows routed it to, and the other sat there queueing
    commands nobody would ever collect. Neither could tell it had lost.

    On POSIX the flag only permits rebinding during TIME_WAIT, which is still
    wanted, so this only changes Windows.
    """

    allow_reuse_address = os.name != "nt"


@dataclass(slots=True)
class _BridgeCommand:
    command_id: str
    action: str
    args: dict[str, Any]
    created_at: float = field(default_factory=time.monotonic)
    event: threading.Event = field(default_factory=threading.Event)
    settled: threading.Event = field(default_factory=threading.Event)
    operation: dict[str, Any] | None = None
    result: dict[str, Any] | None = None
    error: str = ""
    dispatched_at: float = 0.0
    cancelled: bool = False
    runtime_id: str = ""
    deadline_at: float = 0.0


class BrowserExtensionBridge:
    """Small localhost job bridge for the Chrome/Edge current-tab extension.

    Browser extensions cannot listen on a local TCP port, so Loom exposes a
    loopback-only HTTP endpoint and the extension long-polls for commands. The
    Python BrowserBackend enqueues one command, waits for a result, and converts
    the payload back into BrowserPageState.
    """

    def __init__(
        self,
        *,
        host: str = DEFAULT_EXTENSION_HOST,
        port: int = DEFAULT_EXTENSION_PORT,
        token: str | None = None,
        command_timeout: float = 45.0,
        poll_timeout: float = 25.0,
        diagnostics: BrowserDiagnosticLog | None = None,
        shared_service: bool = False,
    ) -> None:
        host = str(host or "").strip()
        if host not in {"127.0.0.1", "::1"}:
            raise ValueError("browser extension bridge host must be 127.0.0.1 or ::1")
        port = int(port)
        if not 0 <= port <= 65535:
            raise ValueError("browser extension bridge port must be within 0..65535")
        if shared_service and port == 0:
            raise ValueError("a shared browser bridge requires a fixed loopback port")
        token = str(token or _load_or_create_install_token()).strip()
        if len(token) < 8:
            raise ValueError("browser extension bridge token must be at least 8 characters")
        self.host = host
        self.port = port
        self.token = token
        self.command_timeout = max(1.0, float(command_timeout))
        self.poll_timeout = max(1.0, min(float(poll_timeout), 30.0))
        self.diagnostics = diagnostics or BrowserDiagnosticLog.from_environment()

        self._condition = threading.Condition(threading.RLock())
        self._commands: list[_BridgeCommand] = []
        self._pending: dict[str, _BridgeCommand] = {}
        self._unresolved: dict[tuple[str, str], _BridgeCommand] = {}
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._closed = False
        self._last_client_id = ""
        self._last_client_version = ""
        self._last_browser_name = ""
        self._last_tab_title = ""
        self._last_tab_url = ""
        self._last_tab_id = ""
        self._last_window_id = ""
        self._last_poll_at = 0.0
        self._last_register_at = 0.0
        self._last_result_at = 0.0
        self._bind_error = ""
        self._shared_service = bool(shared_service)
        self._remote = False
        self._runtime_id = uuid.uuid4().hex
        self._broker_id = uuid.uuid4().hex
        self._runtime_clients: dict[str, float] = {}
        self._runtime_sessions: dict[str, set[str]] = {}
        self._retired_runtimes: set[str] = set()
        self._heartbeat_stop = threading.Event()
        self._heartbeat_thread: threading.Thread | None = None
        # One opener for the whole bridge. Building one per request made every
        # heartbeat and every command rebuild its SSL context, which reloads
        # the Windows certificate store each time and cost more than the
        # loopback request it wrapped.
        self._opener: OpenerDirector | None = None
        self._opener_lock = threading.Lock()
        self._log("bridge.created", host=self.host, port=self.port, command_timeout=self.command_timeout)

    @classmethod
    def from_environment(cls) -> "BrowserExtensionBridge":
        def env(name: str, default: str) -> str:
            return str(os.environ.get(name) or default).strip()

        return cls(
            host=env("LOOM_BROWSER_EXTENSION_HOST", DEFAULT_EXTENSION_HOST),
            port=int(env("LOOM_BROWSER_EXTENSION_PORT", str(DEFAULT_EXTENSION_PORT))),
            token=env("LOOM_BROWSER_EXTENSION_TOKEN", _load_or_create_install_token()),
            command_timeout=float(env("LOOM_BROWSER_EXTENSION_TIMEOUT", "45")),
            shared_service=True,
        )

    @property
    def url(self) -> str:
        host = f"[{self.host}]" if ":" in self.host else self.host
        return f"http://{host}:{self.port}"

    @property
    def connected(self) -> bool:
        if self._closed:
            return False
        if self._remote:
            return bool(self.status().get("connected"))
        with self._condition:
            return bool(self._last_poll_at and time.monotonic() - self._last_poll_at < 40.0)

    @property
    def closed(self) -> bool:
        """True once stop() ran. A stopped bridge cannot be restarted.

        start() would happily bind a fresh server, but _closed stays set and every
        call() raises, so a caller looking to reuse a bridge has to check this
        rather than assume start() is enough.
        """

        with self._condition:
            return self._closed

    def status(self) -> dict[str, object]:
        if self._remote and not self._closed:
            try:
                result = self._remote_request("status")
                return {**result["status"], "bridge_role": "client"}
            except BrowserError:
                return {
                    "connected": False, "bridge_role": "client", "port_conflict": "",
                    "pending_commands": 0, "queued_commands": 0,
                }
        with self._condition:
            return {
                "url": self.url,
                "connected": self.connected,
                "registered": bool(self._last_register_at and time.monotonic() - self._last_register_at < 40.0),
                "command_reader_ready": self.connected,
                "last_client_id": self._last_client_id[-12:] if self._last_client_id else "",
                "last_client_version": self._last_client_version,
                "browser": self._last_browser_name,
                "current_tab": {
                    "title": self._last_tab_title,
                    "url": self._last_tab_url,
                    "tab_id": self._last_tab_id,
                    "window_id": self._last_window_id,
                } if self._last_tab_title or self._last_tab_url else None,
                "pending_commands": len(self._pending),
                "queued_commands": len(self._commands),
                "port_conflict": self._bind_error,
                "diagnostics": self.diagnostics.status(expose_path=False),
                "bridge_role": "service",
                "runtime_clients": len(self._runtime_clients),
            }

    def _loopback_opener(self) -> OpenerDirector:
        """A proxy-free opener, built once and shared by every request.

        The bridge only ever talks to a loopback address, so a proxy is
        never wanted. Reusing the opener keeps the SSL context, and with it
        the Windows certificate store, loaded for the lifetime of the bridge
        instead of once per heartbeat.
        """
        opener = self._opener
        if opener is not None:
            return opener
        with self._opener_lock:
            if self._opener is None:
                self._opener = build_opener(ProxyHandler({}))
            return self._opener

    def _remote_request(self, endpoint: str, body=None, *, timeout: float = 2.0):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        request = Request(
            f"{self.url}/browser-extension/v1/runtime/{endpoint}", data=data,
            headers={"X-Loom-Token": self.token, "X-Loom-Runtime-ID": self._runtime_id,
                     "Content-Type": "application/json"},
        )
        try:
            with self._loopback_opener().open(request, timeout=timeout) as response:
                payload = json.loads(response.read(32_000_000).decode("utf-8"))
        except HTTPError as exc:
            if exc.code == HTTPStatus.UNAUTHORIZED:
                raise BrowserError("existing browser bridge uses a different pairing credential") from None
            raise BrowserError(f"shared browser bridge request failed (HTTP {exc.code})") from None
        except (OSError, URLError, ValueError):
            raise BrowserError("shared browser bridge is unavailable; retry after the service reconnects") from None
        if not isinstance(payload, dict):
            raise BrowserError("invalid shared browser bridge response")
        if payload.get("ok") is not True:
            receipt = payload.get("operation")
            if isinstance(receipt, dict):
                from .browser_session import BrowserOperationError
                raise BrowserOperationError(str(payload.get("error") or "browser operation unresolved"),
                    operation_id=str(receipt["operation_id"]), resource=str(receipt["recovery_scope"]),
                    status=str(receipt["execution_status"]))
            raise BrowserError(str(payload.get("error") or "invalid shared browser bridge response"))
        return payload

    def _connect_existing(self) -> bool:
        try:
            request = Request(f"{self.url}/browser-extension/v1/health")
            with self._loopback_opener().open(request, timeout=1.0) as response:
                health = json.loads(response.read(4096).decode("utf-8"))
        except HTTPError:
            self._bind_error = f"port {self.port} is occupied by a service that is not a compatible Loom browser bridge"
            return False
        except (OSError, URLError):
            return False
        except ValueError:
            self._bind_error = f"port {self.port} is occupied by a service that is not a compatible Loom browser bridge"
            return False
        if not isinstance(health, dict) or health.get("ok") is not True or health.get("protocol_version") != 1:
            self._bind_error = f"port {self.port} is occupied by a service that is not a compatible Loom browser bridge"
            return False
        if health.get("shared_runtime_protocol") != 1:
            self._bind_error = "the existing browser bridge does not support shared runtimes; restart Loom with the updated bridge"
            return False
        try:
            self._remote_request("status")
        except BrowserError as exc:
            self._bind_error = str(exc)
            return False
        self._remote = True
        self._bind_error = ""
        self._log("bridge.shared.connected", port=self.port)
        if self._heartbeat_thread is None:
            self._heartbeat_thread = threading.Thread(target=self._heartbeat, name="loom-browser-bridge-client", daemon=True)
            self._heartbeat_thread.start()
        return True

    def _heartbeat(self) -> None:
        while not self._heartbeat_stop.wait(15.0):
            try:
                self._remote_request("status")
            except BrowserError:
                with self._condition:
                    if not self._closed and self._shared_service:
                        self._remote = False
                        self._bind_error = ""
                        self._start_shared_service()

    def _start_shared_service(self) -> None:
        if self._connect_existing() or self._bind_error:
            return
        # A separate process owns the listening socket, so closing the first
        # Loom runtime cannot take the bridge away from the remaining clients.
        try:
            process = subprocess.Popen(
                # Loom's packaged python.exe is a frozen launcher supporting
                # -c, not Python's general -m CLI. This works in both builds.
                [sys.executable, "-c", "from app.agent_runtime.browser_bridge_service import main; main()"],
                cwd=str(Path(__file__).resolve().parents[2]), stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
        except OSError:
            self._bind_error = "shared browser bridge could not launch its Python service"
            return
        assert process.stdin is not None
        try:
            with process.stdin:
                json.dump({
                    "host": self.host, "port": self.port, "token": self.token,
                    "command_timeout": self.command_timeout, "poll_timeout": self.poll_timeout,
                }, process.stdin)
        except OSError:
            self._bind_error = "shared browser bridge service exited before initialization"
            return
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if self._connect_existing() or self._bind_error:
                return
            # A simultaneous launcher may lose the bind and exit before the
            # winner is ready. Discover the winner for the whole startup window.
            time.sleep(0.05)
        self._bind_error = "shared browser bridge could not start; check the Loom Python runtime"

    @property
    def port_conflict(self) -> str:
        """Why this bridge has no server, when another process owns its port."""

        with self._condition:
            return self._bind_error

    def start(self, *, join_existing: bool = True) -> None:
        """Serve the port, or join the bridge that already does.

        join_existing=False is for the standalone service process. Joining
        registers the caller as a runtime, and a service that lost the port is
        not one: the winner would count a client nobody started.
        """

        with self._condition:
            if self._closed:
                raise BrowserError("browser extension bridge is closed")
            if self._server is not None or self._remote:
                return
            if self._shared_service:
                self._start_shared_service()
                return
            handler_cls = self._make_handler()
            try:
                self._server = _BridgeServer((self.host, self.port), handler_cls)
            except OSError as exc:
                if join_existing and self._connect_existing():
                    return
                # Losing the port must not stop Loom from starting: the browser is
                # one capability, and the honest outcome is a bridge that reports
                # why it is unavailable rather than one that silently competes.
                self._bind_error = self._bind_error or (
                    f"another process already owns the browser bridge port {self.port}. "
                    "This is usually a second Loom instance - close it, or set "
                    "LOOM_BROWSER_EXTENSION_PORT to give this one its own port."
                )
                self._log("bridge.bind.conflict", port=self.port, error=str(exc))
                return
            self._bind_error = ""
            self._server.daemon_threads = True
            self.port = int(self._server.server_address[1])
            self._thread = threading.Thread(
                target=self._server.serve_forever,
                name="loom-browser-extension-bridge",
                daemon=True,
            )
            self._thread.start()
        self._log("bridge.started", host=self.host, port=self.port, url_exposed=False, token_exposed=False)

    def stop(self) -> None:
        with self._condition:
            if self._closed:
                return
            self._closed = True
        self._heartbeat_stop.set()
        if self._remote:
            try:
                self._remote_request("detach", {})
            except BrowserError:
                pass
            return
        with self._condition:
            self._closed = True
            server = self._server
            self._server = None
            for command in list(self._pending.values()):
                command.cancelled = True
                command.error = "browser extension bridge stopped"
                command.event.set()
            self._commands.clear()
            self._pending.clear()
            self._unresolved.clear()
            self._condition.notify_all()
        if server is not None:
            server.shutdown()
            server.server_close()
        self._log("bridge.stopped")

    def _await_result(self, command: "_BridgeCommand", wait_seconds: float) -> bool:
        """Wait for a result, giving up early on a command nothing will collect.

        Waiting out the full window was right for a command the extension is
        working on and wrong for one nobody is there to take: with the extension
        disabled, every call sat for 45 seconds before failing, which is how a
        browser_open came to cost three quarters of a minute to report a broken
        install. A live extension re-polls as soon as each poll returns, so it
        stamps _last_poll_at at least once per poll_timeout; silence past that
        window means the queue has no reader.
        """

        deadline = time.monotonic() + wait_seconds
        silence_limit = self.poll_timeout + _POLL_SILENCE_GRACE_SECONDS
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return command.event.is_set()
            if command.event.wait(min(remaining, _TIMEOUT_POLL_INTERVAL_SECONDS)):
                return True
            with self._condition:
                # Dispatched means the extension has it; how long the page then
                # takes is the page's business and gets the whole window.
                # dispatched_at is 0.0 until collected, never None.
                if command.dispatched_at:
                    continue
                last_poll = self._last_poll_at
            silent_for = time.monotonic() - last_poll if last_poll else None
            if silent_for is None or silent_for > silence_limit:
                return False

    def call(
        self,
        action: str,
        args: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
        _runtime_id: str = "",
    ) -> dict[str, Any]:
        """Run one command in the extension.

        timeout overrides the bridge default for commands that legitimately take
        longer than an interaction, such as waiting for a page condition: the
        default would fire first and report the extension as unresponsive.
        """

        self.start()
        if self.port_conflict:
            # Without this the caller waits out the full command timeout and is
            # told the extension is unresponsive, which sends them to reinstall an
            # extension that was never the problem.
            raise BrowserError(self.port_conflict)
        if self._remote:
            wait_seconds = self.command_timeout if timeout is None else max(1.0, float(timeout))
            response = self._remote_request("call", {"action": str(action), "args": dict(args or {}), "timeout": wait_seconds}, timeout=wait_seconds + 3.0)
            result = response.get("result") or {}
            info = result.get("page_info") if isinstance(result, dict) else None
            if isinstance(info, dict):
                expected = f"{self._runtime_id}:{(args or {}).get('session_id') or 'default'}"
                if info.get("session_id") != expected or info.get("broker_id") != response.get("broker_id"):
                    raise BrowserError("reload the Loom browser extension (0.1.19 or newer) for shared runtime control")
                info["session_id"] = (args or {}).get("session_id")
            return result
        from .browser_session import BrowserOperationError
        resource_key = (_runtime_id, str((args or {}).get("session_id") or "default"))
        with self._condition:
            previous = self._unresolved.get(resource_key)
        if previous is not None:
            # Await the existing receipt rather than enqueueing a duplicate.
            settled = previous.settled.wait(timeout=2.0)
            if not settled or action not in {"state", "screenshot", "tabs"}:
                raise BrowserOperationError(
                    "Original browser operation is unresolved or requires a fresh observation. No new input was sent.",
                    operation_id=previous.command_id, resource=":".join(resource_key), status="not_executed")
            with self._condition:
                self._unresolved.pop(resource_key, None)
        action_name = str(action)
        wait_seconds = self.command_timeout if timeout is None else max(1.0, float(timeout))
        command_args = dict(args or {})
        if command_args.get("session_id"):
            command_args["broker_id"] = self._broker_id
        command = _BridgeCommand(
            command_id=uuid.uuid4().hex,
            action=action_name,
            args=command_args,
            runtime_id=_runtime_id,
            deadline_at=time.monotonic() + wait_seconds,
        )
        self._log(
            "bridge.command.queued",
            command_id=command.command_id,
            action=action_name,
            args=summarize_bridge_args(action_name, command.args),
        )
        with self._condition:
            if self._closed:
                self._log("bridge.command.rejected", command_id=command.command_id, action=action_name, reason="closed")
                raise BrowserError("browser extension bridge is closed")
            if _runtime_id in self._retired_runtimes:
                raise BrowserError("browser runtime is disconnected")
            self._commands.append(command)
            self._pending[command.command_id] = command
            self._condition.notify_all()
        if not self._await_result(command, wait_seconds):
            with self._condition:
                # A command that timed out before the extension collected it must
                # disappear from both indexes. Leaving it in _commands lets an
                # extension that reconnects later execute an operation Loom has
                # already reported as failed (a "ghost" click/type/navigation).
                pending = self._pending.get(command.command_id)
                if pending is command and not command.dispatched_at:
                    self._pending.pop(command.command_id, None)
                    command.cancelled = True
                    self._commands[:] = [queued for queued in self._commands if queued is not command]
                elif pending is command:
                    self._unresolved[resource_key] = command
                phase = "dispatched" if command.dispatched_at else "queued"
                silent_ms = int((time.monotonic() - self._last_poll_at) * 1000) if self._last_poll_at else -1
            elapsed_ms = int((time.monotonic() - command.created_at) * 1000)
            self._log(
                "bridge.command.timeout",
                command_id=command.command_id,
                action=action_name,
                phase=phase,
                elapsed_ms=elapsed_ms,
                poll_silent_ms=silent_ms,
            )
            # These are different failures and the advice differs. Sending someone
            # to reinstall a working extension because a page was slow is how a
            # real 45-second browser_open got reported as a broken install.
            if phase == "dispatched":
                raise BrowserOperationError(
                    f"the browser extension collected this {action_name} command but did not finish it "
                    f"within {elapsed_ms // 1000}s. Completion is unknown; bridge connectivity does not "
                    "prove command execution is healthy. Do not repeat state-changing input until "
                    "the outstanding command has been reconciled.",
                    operation_id=command.command_id, resource=":".join(resource_key),
                )
            raise BrowserOperationError(
                "the Loom browser extension is not collecting commands "
                f"({'never polled this bridge' if silent_ms < 0 else f'last poll {silent_ms // 1000}s ago'}). "
                "Registration heartbeats alone do not establish a command reader. "
                "Install/enable extensions/browser-current-tab and make sure its bridge URL/token match Loom.",
                operation_id=f"reader:{self._broker_id}:{int(self._last_poll_at * 1000)}",
                resource=":".join(resource_key), status="not_executed",
            )
        elapsed_ms = int((time.monotonic() - command.created_at) * 1000)
        if command.error:
            self._log("bridge.command.failed", command_id=command.command_id, action=action_name, elapsed_ms=elapsed_ms, error=command.error)
            if command.operation is not None:
                receipt = command.operation
                if receipt.get("execution_status") == "unknown":
                    with self._condition:
                        self._unresolved[resource_key] = command
                raise BrowserOperationError(command.error, operation_id=str(receipt["operation_id"]),
                    resource=str(receipt["recovery_scope"]), status=str(receipt["execution_status"]))
            try:
                receipt_capable = tuple(int(part) for part in self._last_client_version.split(".")) >= (0, 1, 27)
            except ValueError:
                receipt_capable = False
            if not receipt_capable and command.dispatched_at:
                raise BrowserOperationError(command.error + " Reload browser extension 0.1.27+ before retrying: this version cannot report operation settlement.",
                    operation_id="legacy:" + ":".join(resource_key), resource=":".join(resource_key))
            raise BrowserError(command.error)
        result = command.result or {}
        if not isinstance(result, dict):
            self._log("bridge.command.invalid_result", command_id=command.command_id, action=action_name, elapsed_ms=elapsed_ms)
            raise BrowserError("browser extension returned a non-object result")
        self._log(
            "bridge.command.completed",
            command_id=command.command_id,
            action=action_name,
            elapsed_ms=elapsed_ms,
            result=summarize_browser_state_payload(result, include_dom_excerpt=action_name not in {"type_text", "send_text"})
            if action_name != "screenshot"
            else {"png_base64": "[bytes omitted]"},
        )
        return result

    def _log(self, event: str, **fields: Any) -> None:
        try:
            self.diagnostics.event(event, **fields)
        except Exception:
            return

    def _touch_runtime(self, runtime_id: str) -> None:
        with self._condition:
            if not runtime_id or runtime_id in self._retired_runtimes or self._closed:
                raise BrowserError("browser runtime is disconnected")
            self._runtime_clients[runtime_id] = time.monotonic()

    def detach_runtime(self, runtime_id: str, *, retire: bool = True) -> None:
        """Drop a runtime, its pending commands and its tabs.

        retire refuses the id from then on, so a late request of a runtime that
        said it is stopping cannot register it again.
        """

        with self._condition:
            if retire:
                self._retired_runtimes.add(runtime_id)
            self._runtime_clients.pop(runtime_id, None)
            sessions = self._runtime_sessions.pop(runtime_id, set())
            for command_id, command in list(self._pending.items()):
                if command.runtime_id != runtime_id:
                    continue
                command.cancelled = True
                command.error = "browser runtime disconnected"
                command.event.set()
                self._pending.pop(command_id, None)
            self._commands[:] = [command for command in self._commands if not command.cancelled]
            # These releases are queued after any already-dispatched action.
            # The extension orders commands per session and preserves all pages.
            for session in sessions:
                command = _BridgeCommand(
                    command_id=uuid.uuid4().hex, action="release_tabs",
                    args={"session_id": session, "broker_id": self._broker_id},
                )
                self._commands.append(command)
                self._pending[command.command_id] = command
            self._condition.notify_all()

    def reap_runtimes(self, *, idle_seconds: float = 90.0) -> int:
        """Drop runtimes that went quiet, without banning them.

        Silence is only a guess that the runtime is gone: a PC that slept looks
        the same. If it is alive, its next request registers it again.
        """

        with self._condition:
            stale = [runtime for runtime, stamp in self._runtime_clients.items()
                     if time.monotonic() - stamp > idle_seconds]
            # Under the same lock, so a runtime that just spoke is not dropped.
            for runtime in stale:
                self.detach_runtime(runtime, retire=False)
        return len(stale)

    def _make_handler(self):
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            server_version = "LoomBrowserExtensionBridge/0.1"
            # One handler serves one request: HTTP/1.0, no keep-alive.
            _body_read = False

            def log_message(self, format: str, *args: Any) -> None:  # pragma: no cover - keep stdio clean
                return

            def do_OPTIONS(self) -> None:
                # Chrome extensions with host permissions do not need page-style
                # CORS opt-in. Deliberately omit Access-Control-Allow-Origin so an
                # arbitrary web page cannot use this localhost service as an API.
                self._send_json({"ok": True})

            def do_GET(self) -> None:
                parsed = urlsplit(self.path)
                if parsed.path == "/browser-extension/v1/health":
                    self._send_json({"ok": True, "protocol_version": 1, "shared_runtime_protocol": 1})
                    return
                if parsed.path == "/browser-extension/v1/runtime/status":
                    if not self._authorized(parsed):
                        self._send_json({"ok": False, "error": "unauthorized"}, HTTPStatus.UNAUTHORIZED)
                        return
                    try:
                        runtime = self._runtime_id()
                        bridge._touch_runtime(runtime)
                        self._send_json({"ok": True, "status": bridge.status()})
                    except BrowserError as exc:
                        from .browser_session import BrowserOperationError
                        self._send_json({"ok": False, "error": str(exc),
                                         **({"operation": exc.to_result_data()} if isinstance(exc, BrowserOperationError) else {})})
                    return
                if parsed.path == "/browser-extension/v1/poll":
                    if not self._authorized(parsed):
                        bridge._log("bridge.auth.rejected", endpoint="poll")
                        self._send_json({"ok": False, "error": "unauthorized"}, HTTPStatus.UNAUTHORIZED)
                        return
                    params = parse_qs(parsed.query)
                    client_id = str((params.get("client_id") or [""])[0])[:128]
                    version = str((params.get("version") or [""])[0])[:64]
                    browser_name = str((params.get("browser") or [""])[0])[:64]
                    deadline = time.monotonic() + bridge.poll_timeout
                    with bridge._condition:
                        bridge._last_client_id = client_id or bridge._last_client_id
                        bridge._last_client_version = version or bridge._last_client_version
                        bridge._last_browser_name = browser_name or bridge._last_browser_name
                        bridge._last_poll_at = time.monotonic()
                        command: _BridgeCommand | None = None
                        while command is None and not bridge._closed:
                            while bridge._commands:
                                candidate = bridge._commands.pop(0)
                                if candidate.cancelled:
                                    continue
                                if bridge._pending.get(candidate.command_id) is not candidate:
                                    continue
                                if candidate.args.get("broker_id"):
                                    try:
                                        compatible = tuple(int(part) for part in version.split(".")) >= (0, 1, 19)
                                    except ValueError:
                                        compatible = False
                                    if not compatible:
                                        candidate.error = "reload the Loom browser extension (0.1.19 or newer) for shared runtime control"
                                        bridge._pending.pop(candidate.command_id, None)
                                        candidate.event.set()
                                        continue
                                candidate.dispatched_at = time.monotonic()
                                command = candidate
                                break
                            if command is not None:
                                break
                            remaining = deadline - time.monotonic()
                            if remaining <= 0:
                                self._send_json({"ok": True, "command": None})
                                return
                            bridge._condition.wait(timeout=remaining)
                        if bridge._closed:
                            self._send_json({"ok": False, "error": "bridge closed"}, HTTPStatus.GONE)
                            return
                        if command is None:
                            self._send_json({"ok": True, "command": None})
                            return
                    bridge._log(
                        "bridge.command.dispatched",
                        command_id=command.command_id,
                        action=command.action,
                        client_id=client_id[-12:],
                        client_version=version,
                        queued_ms=int((command.dispatched_at - command.created_at) * 1000),
                    )
                    self._send_json(
                        {
                            "ok": True,
                            "command": {
                                "id": command.command_id,
                                "action": command.action,
                                "args": command.args,
                                "timeout_ms": max(1, int((command.deadline_at - time.monotonic()) * 1000) - 1000),
                            },
                        }
                    )
                    return
                self._send_json({"ok": False, "error": "not found"}, HTTPStatus.NOT_FOUND)

            def do_POST(self) -> None:
                parsed = urlsplit(self.path)
                if parsed.path in {"/browser-extension/v1/runtime/call", "/browser-extension/v1/runtime/detach"}:
                    if not self._authorized(parsed):
                        self._send_json({"ok": False, "error": "unauthorized"}, HTTPStatus.UNAUTHORIZED)
                        return
                    try:
                        runtime = self._runtime_id()
                        if parsed.path.endswith("/detach"):
                            bridge.detach_runtime(runtime)
                            self._send_json({"ok": True})
                            return
                        body = self._read_json()
                        bridge._touch_runtime(runtime)
                        action = body.get("action")
                        arguments = body.get("args")
                        if not isinstance(action, str) or not action or not isinstance(arguments, dict):
                            raise BrowserError("runtime call requires an action and object arguments")
                        session = f"{runtime}:{arguments.get('session_id') or 'default'}"
                        arguments = {**arguments, "session_id": session, "broker_id": bridge._broker_id}
                        with bridge._condition:
                            if runtime in bridge._retired_runtimes:
                                raise BrowserError("browser runtime is disconnected")
                            bridge._runtime_sessions.setdefault(runtime, set()).add(session)
                        result = bridge.call(action, arguments, timeout=min(300.0, max(1.0, float(body.get("timeout") or bridge.command_timeout))), _runtime_id=runtime)
                        if action == "release_tabs":
                            with bridge._condition:
                                bridge._runtime_sessions.get(runtime, set()).discard(session)
                        self._send_json({"ok": True, "result": result, "broker_id": bridge._broker_id})
                    except (BrowserError, ValueError, TypeError) as exc:
                        from .browser_session import BrowserOperationError
                        self._send_json({"ok": False, "error": str(exc),
                                         **({"operation": exc.to_result_data()} if isinstance(exc, BrowserOperationError) else {})})
                    return
                if parsed.path == "/browser-extension/v1/register":
                    if not self._authorized(parsed):
                        bridge._log("bridge.auth.rejected", endpoint="register")
                        self._send_json({"ok": False, "error": "unauthorized"}, HTTPStatus.UNAUTHORIZED)
                        return
                    body = self._read_json()
                    with bridge._condition:
                        bridge._last_client_id = str(body.get("client_id") or "")[:128]
                        bridge._last_client_version = str(body.get("version") or "")[:64]
                        bridge._last_browser_name = str(body.get("browser") or "")[:64]
                        active_tab = body.get("active_tab")
                        if isinstance(active_tab, dict):
                            bridge._last_tab_title = str(active_tab.get("title") or "")[:500]
                            bridge._last_tab_url = str(active_tab.get("url") or "")[:4000]
                            bridge._last_tab_id = str(active_tab.get("tab_id") or "")[:64]
                            bridge._last_window_id = str(active_tab.get("window_id") or "")[:64]
                        bridge._last_register_at = time.monotonic()
                    bridge._log(
                        "bridge.client.registered",
                        client_id=bridge._last_client_id[-12:],
                        client_version=bridge._last_client_version,
                        protocol_version=body.get("protocol_version"),
                    )
                    self._send_json({"ok": True, "protocol_version": 1})
                    return
                if parsed.path == "/browser-extension/v1/result":
                    if not self._authorized(parsed):
                        bridge._log("bridge.auth.rejected", endpoint="result")
                        self._send_json({"ok": False, "error": "unauthorized"}, HTTPStatus.UNAUTHORIZED)
                        return
                    body = self._read_json()
                    command_id = str(body.get("id") or "")
                    ok = body.get("ok") is True
                    with bridge._condition:
                        command = bridge._pending.get(command_id)
                        operation = body.get("operation")
                        unresolved = isinstance(operation, dict) and operation.get("execution_status") == "unknown"
                        if not unresolved:
                            bridge._pending.pop(command_id, None)
                        bridge._last_result_at = time.monotonic()
                    if command is not None and not command.cancelled:
                        command.operation = operation if isinstance(operation, dict) else None
                        command.error = ""
                        if ok:
                            result = body.get("result") or {}
                            command.result = result if isinstance(result, dict) else {"value": result}
                        else:
                            command.error = str(body.get("error") or "browser extension command failed")
                        command.event.set()
                        if not unresolved:
                            command.settled.set()
                        bridge._log(
                            "bridge.result.received",
                            command_id=command.command_id,
                            action=command.action,
                            ok=ok,
                            elapsed_ms=int((time.monotonic() - command.created_at) * 1000),
                            error=command.error,
                        )
                    else:
                        bridge._log("bridge.result.orphaned", command_id=command_id, ok=ok)
                    self._send_json({"ok": True})
                    return
                self._send_json({"ok": False, "error": "not found"}, HTTPStatus.NOT_FOUND)

            def _authorized(self, parsed) -> bool:
                origin = str(self.headers.get("Origin") or "").strip()
                if origin and not origin.startswith("chrome-extension://"):
                    return False
                supplied = self.headers.get("X-Loom-Token", "")
                return hmac.compare_digest(str(supplied), bridge.token)

            def _runtime_id(self) -> str:
                value = str(self.headers.get("X-Loom-Runtime-ID") or "")
                try:
                    if uuid.UUID(value).hex != value:
                        raise ValueError
                except ValueError:
                    raise BrowserError("invalid browser runtime identity") from None
                return value

            def _drain_body(self) -> None:
                """Read whatever of the request body nobody asked for.

                Closing a socket with unread input resets the connection, and
                the client then loses the reply it was just sent.
                """

                if self._body_read:
                    return
                self._body_read = True
                try:
                    remaining = min(int(self.headers.get("Content-Length") or "0"), 10_000_000)
                    while remaining > 0:
                        chunk = self.rfile.read(min(remaining, 65_536))
                        if not chunk:
                            return
                        remaining -= len(chunk)
                except (OSError, ValueError):
                    return

            def _read_json(self) -> dict[str, Any]:
                self._body_read = True
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(min(length, 10_000_000)) if length > 0 else b"{}"
                try:
                    payload = json.loads(raw.decode("utf-8"))
                except Exception as exc:
                    raise ValueError("invalid JSON body") from exc
                if not isinstance(payload, dict):
                    raise ValueError("JSON body must be an object")
                return payload

            def _send_json(self, payload: dict[str, Any], status: int | HTTPStatus = HTTPStatus.OK) -> None:
                self._drain_body()
                data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(int(status))
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)

        return Handler


class BrowserExtensionSessionBackend:
    """BrowserBackend that controls the user's currently active extension tab."""

    backend_name = "browser-extension"

    def __init__(self, *, options: BrowserLaunchOptions, bridge: BrowserExtensionBridge) -> None:
        self.options = options
        self.bridge = bridge
        self.state_revision = 0
        self._started = False
        self._started_at_ms = 0
        self._tab_id = ""
        self._session_id = str(uuid.uuid4())

    def start(self) -> BrowserPageState:
        self.bridge.start()
        self._started = True
        # Wall clock, not monotonic: it is compared against chrome.downloads
        # startTime inside the browser.
        self._started_at_ms = int(time.time() * 1000)
        self._log("backend.session.started", allowed_domains=list(self.options.allowed_domains), headless=self.options.headless)
        return self.state()

    def _target_args(self, extra: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = dict(extra or {})
        payload["session_id"] = self._session_id
        if self._tab_id:
            payload["tab_id"] = self._tab_id
        return payload

    def _call_state(self, action: str, args: dict[str, Any] | None = None) -> BrowserPageState:
        payload = dict(args or {})
        payload["session_id"] = self._session_id
        self._log(
            "backend.action.started",
            action=action,
            state_revision=self.state_revision,
            tab_id=self._tab_id,
            args=summarize_bridge_args(action, payload),
        )
        result = self.bridge.call(action, payload)
        state = self._state_from_result(result)
        self._log(
            "backend.action.completed",
            action=action,
            state_revision=self.state_revision,
            tab_id=self._tab_id,
            state=summarize_browser_state_payload(result, include_dom_excerpt=action not in {"type_text", "send_text"}),
        )
        return state

    def state(self) -> BrowserPageState:
        return self._call_state("state", self._target_args())

    def navigate(self, url: str, *, new_tab: bool = False) -> BrowserPageState:
        return self._call_state("navigate", self._target_args({"url": url, "new_tab": bool(new_tab)}))

    def click(self, index: int) -> BrowserPageState:
        return self._call_state("click", self._target_args({"index": int(index)}))

    def type_text(self, index: int, text: str, *, clear: bool = True) -> BrowserPageState:
        return self._call_state(
            "type_text",
            self._target_args({"index": int(index), "text": str(text), "clear": bool(clear)}),
        )

    def click_at(self, x: int, y: int, button: str = "left") -> BrowserPageState:
        return self._call_state(
            "click_at",
            self._target_args({"x": int(x), "y": int(y), "button": str(button)}),
        )

    def send_text(self, text: str) -> BrowserPageState:
        value = str(text)
        if not value:
            raise ValueError("browser send_text must not be empty")
        if len(value) > 8000:
            raise ValueError("browser send_text exceeds 8000 characters")
        return self._call_state("send_text", self._target_args({"text": value}))

    def scroll(self, direction: str, amount: int) -> BrowserPageState:
        return self._call_state("scroll", self._target_args({"direction": str(direction), "amount": int(amount)}))

    def go_back(self) -> BrowserPageState:
        return self._call_state("go_back", self._target_args())

    def refresh(self) -> BrowserPageState:
        return self._call_state("refresh", self._target_args())

    def tabs(self) -> BrowserPageState:
        return self._call_state("tabs", self._target_args())

    def switch_tab(self, tab_id: str) -> BrowserPageState:
        return self._call_state("switch_tab", {"tab_id": str(tab_id)})

    def close_tab(self, tab_id: str) -> BrowserPageState:
        return self._call_state("close_tab", {"tab_id": str(tab_id)})

    def go_forward(self) -> BrowserPageState:
        return self._call_state("go_forward", self._target_args())

    def find_text(self, text: str, direction: str = "down") -> BrowserPageState:
        value = str(text or "").strip()
        if not value:
            raise ValueError("browser find text must not be empty")
        if len(value) > 500:
            raise ValueError("browser find text exceeds 500 characters")
        # The extension walks text nodes, so direction does not apply; it is
        # accepted to keep one call shape across both backends.
        result = self.bridge.call("find_text", self._target_args({"text": value}))
        if not bool(result.get("found")):
            raise BrowserTextNotFoundError("browser find matched no text on the page")
        return self._state_from_result(result)

    def dropdown_options(self, index: int) -> list[dict[str, Any]]:
        return self.dropdown_options_info(index)["options"]

    def dropdown_options_info(self, index: int) -> dict[str, Any]:
        result = self.bridge.call(
            "dropdown_options", self._target_args({"index": int(index)})
        )
        raw = result.get("options")
        return {"options": [dict(item) for item in raw][:300] if isinstance(raw, list) else [],
                "control_kind": str(result.get("control_kind") or "unknown")}

    def evaluate(self, expression: str, *, await_promise: bool = True) -> dict[str, Any]:
        source = str(expression or "")
        if not source.strip():
            raise ValueError("browser evaluate expression must not be empty")
        if len(source) > 20_000:
            raise ValueError("browser evaluate expression exceeds 20,000 characters")
        # The page action resolves synchronously; a promise has to be awaited by
        # the expression itself, which is why the flag is accepted and ignored.
        result = self.bridge.call("evaluate", self._target_args({"expression": source}))
        return dict(result) if isinstance(result, dict) else {"ok": False, "error": "no result"}

    def wait_for(
        self,
        *,
        seconds: float = 0.0,
        for_text: str = "",
        until: str = "",
        timeout_seconds: float = 15.0,
    ) -> dict[str, Any]:
        text = str(for_text or "").strip()
        expression = str(until or "").strip()
        if text and expression:
            raise ValueError("browser wait takes either for_text or until, not both")
        if text:
            if len(text) > 500:
                raise ValueError("browser wait text exceeds 500 characters")
            literal = json.dumps(text)
            expression = (
                "(() => { const t = document.body && document.body.innerText;"
                f" return !!t && t.indexOf({literal}) !== -1; }})()"
            )
        elif expression and len(expression) > 20_000:
            raise ValueError("browser wait condition exceeds 20,000 characters")
        delay = max(0.0, min(float(seconds or 0.0), 60.0))
        if not expression and delay <= 0:
            raise ValueError("browser wait needs seconds, for_text, or until")
        result = self.bridge.call(
            "wait_for",
            self._target_args(
                {"until": expression, "seconds": delay, "timeout_seconds": float(timeout_seconds)}
            ),
            timeout=max(5.0, float(timeout_seconds) + 10.0),
        )
        return dict(result) if isinstance(result, dict) else {"satisfied": False, "waited_ms": 0}

    def cookies(self) -> list[dict[str, Any]]:
        result = self.bridge.call("cookies", self._target_args())
        raw = result.get("cookies")
        return [dict(item) for item in raw] if isinstance(raw, list) else []

    def clear_cookies(self) -> None:
        self.bridge.call("clear_cookies", self._target_args())

    def storage_origins(self) -> list[dict[str, Any]]:
        # Only the current origin: a content script cannot read another origin's
        # storage, unlike the CDP path which enumerates every origin.
        result = self.bridge.call("origin_storage", self._target_args())
        raw = result.get("origins")
        return [dict(item) for item in raw] if isinstance(raw, list) else []

    def downloaded_files(self) -> list[str]:
        # The extension can see every download in the user's browser, so it is
        # told when this session began and reports nothing older.
        result = self.bridge.call("downloads", self._target_args({"since_ms": self._started_at_ms}))
        raw = result.get("files")
        if not isinstance(raw, list):
            return []
        return [str(item.get("path") or "") for item in raw if isinstance(item, dict)]

    def hover(self, index: int) -> BrowserPageState:
        return self._call_state("hover", self._target_args({"index": int(index)}))

    def press_key(self, key: str) -> BrowserPageState:
        return self._call_state("press_key", self._target_args({"key": str(key)}))

    def select_option(self, index: int, value: str) -> BrowserPageState:
        return self._call_state("select_option", self._target_args({"index": int(index), "value": str(value)}))

    def drag(self, source_index: int, target_index: int) -> BrowserPageState:
        return self._call_state(
            "drag",
            self._target_args({"source_index": int(source_index), "target_index": int(target_index)}),
        )

    def screenshot(self, *, full_page: bool = False) -> bytes:
        self._log("backend.action.started", action="screenshot", state_revision=self.state_revision, tab_id=self._tab_id, full_page=bool(full_page))
        result = self.bridge.call("screenshot", self._target_args({"full_page": bool(full_page)}))
        encoded = str(result.get("png_base64") or "")
        if not encoded:
            self._log("backend.action.failed", action="screenshot", state_revision=self.state_revision, tab_id=self._tab_id, error="empty screenshot")
            raise BrowserError("browser extension returned an empty screenshot")
        try:
            data = base64.b64decode(encoded, validate=True)
        except Exception as exc:
            self._log("backend.action.failed", action="screenshot", state_revision=self.state_revision, tab_id=self._tab_id, error="invalid screenshot data")
            raise BrowserError("browser extension returned invalid screenshot data") from exc
        self._log("backend.action.completed", action="screenshot", state_revision=self.state_revision, tab_id=self._tab_id, bytes=len(data))
        return data

    def finish_turn(self) -> None:
        if self._started:
            self.bridge.call("finish_turn", {"session_id": self._session_id}, timeout=5.0)

    def close(self) -> None:
        was_started = self._started
        self._started = False
        released = -1
        if was_started:
            try:
                # Tab ownership lives in the browser and outlives this session, so
                # it has to be handed back explicitly or the next task inherits
                # tabs the user has since gone back to using. A short timeout: a
                # close must not block on an extension that is already gone, and
                # a browser that never answers has no ownership left to release.
                result = self.bridge.call("release_tabs", {"session_id": self._session_id}, timeout=5.0)
                released = int(result.get("released") or 0)
            except Exception:
                released = -1
        self._log(
            "backend.session.closed",
            state_revision=self.state_revision,
            tab_id=self._tab_id,
            released_tabs=released,
        )

    def _log(self, event: str, **fields: Any) -> None:
        diagnostics = getattr(self.bridge, "diagnostics", None)
        if diagnostics is None:
            return
        try:
            diagnostics.event(event, **fields)
        except Exception:
            return

    def _state_from_result(self, result: dict[str, Any]) -> BrowserPageState:
        page_info = result.get("page_info") if isinstance(result.get("page_info"), dict) else {}
        if page_info.get("session_id") != self._session_id:
            # Old extensions ignore session_id and release every controller's
            # tabs. Never silently enable parallel control against that worker.
            self._started = False
            raise BrowserError(
                "Reload or repair the Loom browser extension (0.1.18 or newer) "
                "to enable isolated browser sessions."
            )
        self.state_revision += 1
        tabs_raw = result.get("tabs") or ()
        tabs: list[dict[str, object]] = []
        if isinstance(tabs_raw, list):
            for item in tabs_raw[:100]:
                if not isinstance(item, dict):
                    continue
                tabs.append(
                    {
                        "tab_id": str(item.get("tab_id") or item.get("id") or "")[:128],
                        "window_id": str(item.get("window_id") or "")[:128],
                        "url": str(item.get("url") or "")[:4000],
                        "title": str(item.get("title") or "")[:1000],
                        "active": bool(item.get("active", False)),
                        "current_window": bool(item.get("current_window", False)),
                    }
                )
        errors_raw = result.get("errors") or ()
        errors = tuple(str(item)[:2000] for item in errors_raw if item) if isinstance(errors_raw, list) else ()
        tab_id = str(page_info.get("tab_id") or result.get("tab_id") or "").strip()
        if tab_id:
            self._tab_id = tab_id[:128]
        page_info = {
            "backend": self.backend_name,
            "capture_mode": "current_active_tab",
            **page_info,
        }
        return BrowserPageState(
            url=str(result.get("url") or "about:blank"),
            title=str(result.get("title") or ""),
            dom=str(result.get("dom") or ""),
            tabs=tuple(tabs),
            page_info=page_info,
            errors=errors,
        )


__all__ = [
    "BrowserExtensionBridge",
    "BrowserExtensionSessionBackend",
]
