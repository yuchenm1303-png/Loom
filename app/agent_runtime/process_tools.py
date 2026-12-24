from __future__ import annotations

import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Mapping

from .contracts import AgentEventKind, ToolEffect
from .process_runtime import (
    _MAX_TIMEOUT_SECONDS,
    ManagedProcess,
    ProcessSnapshot,
    ProcessState,
    ProcessStore,
    validate_argv,
    validate_terminal_size,
    validate_timeout,
)
from .tools import AgentTool, ToolContext, ToolExposure, ToolResult


# Long enough for a process that honours the interrupt to exit, short enough
# that the agent is not left waiting on one that never will.
INTERRUPT_SETTLE_SECONDS = 1.5


_MAX_WAIT_SECONDS = 120.0
_READY_TIMEOUT_SECONDS = 60
_READY_POLL_SECONDS = 0.25
_READY_HOSTS = {"localhost", "127.0.0.1", "::1"}


def _store(context: ToolContext) -> ProcessStore:
    store = context.service("process_store")
    if not isinstance(store, ProcessStore):
        raise RuntimeError("process runtime service is unavailable")
    return store


def _scratch_root(context: ToolContext) -> Path | None:
    # The session's run-artifacts folder, not only this turn's: work that spans
    # turns (a project review continued over episodes) runs probes written earlier.
    scratch = context.services.get("run_scratch_dir")
    return Path(scratch).parent if scratch else None


def _validate_env(raw: object) -> Mapping[str, object] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("env must be an object of string values")
    if len(raw) > 256:
        raise ValueError("env contains too many entries")
    if any(not isinstance(value, str) for value in raw.values()):
        raise ValueError("env values must be strings")
    return {str(key): value for key, value in raw.items()}


def _resolve_command(context: ToolContext, arguments: dict[str, Any], *, server: bool = False):
    argv = validate_argv(arguments["argv"])
    relative_cwd = str(arguments.get("cwd") or ".").strip() or "."
    cwd = context.resolve_workspace_path(relative_cwd)
    if not cwd.is_dir():
        raise ValueError("command cwd must be a workspace directory")
    from .host_process_guard import host_kill_reason

    refusal = host_kill_reason(argv, cwd)
    if refusal:
        raise ValueError(refusal)
    # A preview server lives across edits and turns; two minutes would kill it
    # between the first look and the second.
    timeout_seconds = (validate_timeout(arguments.get("timeout_seconds"), default=_MAX_TIMEOUT_SECONDS)
                       if server else validate_timeout(arguments.get("timeout_seconds")))
    stdin_text = str(arguments.get("stdin") or "")
    if len(stdin_text) > 256_000:
        raise ValueError("stdin exceeds 256,000 characters")
    env = _validate_env(arguments.get("env"))
    # A caller that shares the machine among sessions (long-goal lines) sets what each command starts with;
    # what the command asked for explicitly still wins.
    provider = context.services.get("session_exec_env")
    inherited = provider(context.session_id) if callable(provider) else None
    if inherited:
        env = {**inherited, **(env or {})}
    use_pty = bool(arguments.get("pty", False))
    rows, cols = validate_terminal_size(arguments.get("rows", 24), arguments.get("cols", 80))
    return argv, relative_cwd, cwd, timeout_seconds, stdin_text, env, use_pty, rows, cols


def _result_from_snapshot(snapshot: ProcessSnapshot, *, content_prefix: str = "") -> ToolResult:
    parts: list[str] = []
    if content_prefix:
        parts.append(content_prefix)
    parts.append(
        f"process={snapshot.process_id} status={snapshot.state.value} backend={snapshot.backend}"
    )
    if snapshot.pty:
        parts.append(f"pty={snapshot.rows}x{snapshot.cols}")
    if snapshot.sandbox.enforced:
        parts.append(f"sandbox={snapshot.sandbox.backend.value}:{snapshot.sandbox.mode.value}")
    elif snapshot.sandbox.mode.value != "disabled":
        parts.append(f"sandbox=not-enforced ({snapshot.sandbox.reason})")
    if snapshot.returncode is not None:
        parts.append(f"exit={snapshot.returncode}")
    if snapshot.returncode and len(snapshot.stderr) > 512:
        # Put the final diagnostic before noisy startup warnings for narrow UI previews.
        last = snapshot.stderr.rstrip().splitlines()
        if last:
            parts.append("Last stderr line: " + last[-1][:320])
    if snapshot.output_truncated:
        parts.append(
            f"[loom: output is bounded; oldest data was dropped "
            f"({snapshot.dropped_bytes} bytes reported dropped)]"
        )
    if snapshot.stdout:
        label = "terminal" if snapshot.pty else "stdout"
        parts.append(f"{label}:\n{snapshot.stdout}")
    if snapshot.stderr:
        parts.append(f"stderr:\n{snapshot.stderr}")
    if snapshot.failure:
        parts.append(f"runtime failure: {snapshot.failure}")
    ok = snapshot.running or snapshot.returncode == 0
    if snapshot.state in {ProcessState.TIMED_OUT, ProcessState.FAILED}:
        ok = False
    return ToolResult(ok=ok, content="\n".join(parts), data=snapshot.to_dict())


def _emit_started(
    context: ToolContext,
    managed: ManagedProcess,
    *,
    relative_cwd: str,
    background: bool,
) -> None:
    snapshot = managed.snapshot()
    context.emit(
        AgentEventKind.PROCESS_STARTED,
        {
            "process_id": managed.process_id,
            "argv": list(managed.argv),
            "cwd": relative_cwd,
            "background": background,
            "backend": managed.backend.name,
            "pty": managed.backend.pty,
            "rows": snapshot.rows,
            "cols": snapshot.cols,
            "state": snapshot.state.value,
            "sandbox": managed.sandbox.to_dict(),
        },
    )


def _emit_output(context: ToolContext, managed: ManagedProcess, stdout: str, stderr: str) -> None:
    durable_stdout, durable_stderr, truncated = managed.bounded_event_output(stdout, stderr)
    if not durable_stdout and not durable_stderr:
        return
    context.emit(
        AgentEventKind.PROCESS_OUTPUT,
        {
            "process_id": managed.process_id,
            "stdout": durable_stdout,
            "stderr": durable_stderr,
            "pty": managed.backend.pty,
            "truncated": truncated,
        },
    )


def _emit_snapshot_delta(
    context: ToolContext,
    managed: ManagedProcess,
    snapshot: ProcessSnapshot,
) -> None:
    if snapshot.stdout_delta or snapshot.stderr_delta:
        _emit_output(context, managed, snapshot.stdout_delta, snapshot.stderr_delta)


def _emit_exit_once(
    context: ToolContext,
    managed: ManagedProcess,
    snapshot: ProcessSnapshot,
) -> None:
    if snapshot.running or not managed.claim_exit_event():
        return
    context.emit(
        AgentEventKind.PROCESS_EXITED,
        {
            "process_id": snapshot.process_id,
            "returncode": snapshot.returncode,
            "timed_out": snapshot.timed_out,
            "state": snapshot.state.value,
            "backend": snapshot.backend,
            "pty": snapshot.pty,
            "output_truncated": snapshot.output_truncated,
            "dropped_bytes": snapshot.dropped_bytes,
            "failure": snapshot.failure,
            "sandbox": snapshot.sandbox.to_dict(),
        },
    )


def _validate_ready_url(raw: object) -> str:
    url = str(raw or "").strip()
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in {"http", "https"} or (parsed.hostname or "").lower() not in _READY_HOSTS:
        raise ValueError("ready_url must be an http(s) URL on localhost, 127.0.0.1 or [::1]")
    return url


def _validate_ready_timeout(raw: object) -> float:
    if isinstance(raw, bool):
        raise ValueError("ready_timeout_seconds must be a number")
    seconds = float(_READY_TIMEOUT_SECONDS if raw is None else raw)
    if not 1 <= seconds <= _MAX_WAIT_SECONDS:
        raise ValueError(f"ready_timeout_seconds must be within 1..{int(_MAX_WAIT_SECONDS)}")
    return seconds


def _url_answers(url: str, *, timeout: float = 1.0) -> bool:
    """Whether a server is listening at ``url``: any HTTP response counts.

    A dev server often has no page at its root, so a 404 still means ready.
    Proxies are bypassed (a configured HTTP(S)_PROXY would answer for
    localhost itself) and loopback certificates are not verified.
    """
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPSHandler(context=ssl._create_unverified_context()),
    )
    try:
        with opener.open(url, timeout=timeout):
            return True
    except urllib.error.HTTPError:
        return True
    except (urllib.error.URLError, OSError, ValueError):
        return False


def _await_ready(
    context: ToolContext,
    managed: ManagedProcess,
    url: str,
    ready_timeout: float,
    *,
    reused: bool,
) -> ToolResult:
    deadline = time.monotonic() + ready_timeout
    while True:
        snapshot = managed.snapshot(drain_delta=True)
        _emit_snapshot_delta(context, managed, snapshot)
        if context.cancelled:
            managed.terminate_tree()
            snapshot = managed.snapshot(drain_delta=True)
            _emit_exit_once(context, managed, snapshot)
            return ToolResult(ok=False, content="Start cancelled and the server process tree was terminated.",
                              data={**snapshot.to_dict(), "ready_url": url, "ready": False})
        if not snapshot.running:
            _emit_exit_once(context, managed, snapshot)
            result = _result_from_snapshot(
                snapshot, content_prefix=f"Server exited before {url} answered.")
            return ToolResult(ok=False, content=result.content,
                              data={**result.data, "ready_url": url, "ready": False})
        if _url_answers(url):
            prefix = (f"Reusing this conversation's running server; {url} answers." if reused
                      else f"Server ready; {url} answers.")
            result = _result_from_snapshot(snapshot, content_prefix=prefix + (
                " It keeps running across edits and turns: reload the page after a change instead of "
                "starting it again, and stop it with exec_terminate when done."))
            return ToolResult(ok=True, content=result.content,
                              data={**result.data, "ready_url": url, "ready": True, "reused": reused})
        if time.monotonic() >= deadline:
            result = _result_from_snapshot(snapshot, content_prefix=(
                f"{url} did not answer within {ready_timeout:g}s; the process is still running. "
                "Check its output for the address it chose, or exec_wait and retry."))
            return ToolResult(ok=False, content=result.content,
                              data={**result.data, "ready_url": url, "ready": False})
        time.sleep(_READY_POLL_SECONDS)


def _start_server(context: ToolContext, arguments: dict[str, Any]) -> ToolResult:
    """Start a dev/preview server and return once its URL answers, reusing one already running."""
    if arguments.get("wait") is True or arguments.get("pty"):
        raise ValueError("ready_url starts a background server: omit wait (or set wait=false) and pty")
    url = _validate_ready_url(arguments.get("ready_url"))
    ready_timeout = _validate_ready_timeout(arguments.get("ready_timeout_seconds"))
    argv, relative_cwd, cwd, timeout_seconds, stdin_text, env, _pty, rows, cols = _resolve_command(
        context, arguments, server=True)
    store = _store(context)
    # The same command in the same folder is the same server: wait on it rather
    # than start a second copy that would fight it for the port.
    same = next((s for s in reversed(store.list_for_session(context.session_id))
                 if s.running and tuple(s.argv) == tuple(argv) and Path(s.cwd) == cwd.resolve()), None)
    if same is not None:
        return _await_ready(context, store.get(same.process_id, session_id=context.session_id),
                            url, ready_timeout, reused=True)
    if _url_answers(url):
        return ToolResult(ok=True, content=(
            f"{url} already answers, so no second server was started. This conversation did not start it: "
            "it may serve another checkout or code from before your edits. If that matters, stop it or "
            "start this server on a free port."),
            data={"ready_url": url, "ready": True, "reused": True, "process_id": None})
    managed = store.start(
        session_id=context.session_id,
        argv=argv,
        cwd=cwd,
        workspace=context.workspace,
        permission_mode=context.permission_mode,
        permissions=context.services.get("permission_snapshot"),
        environment_policy=context.services.get("environment_policy"),
        timeout_seconds=timeout_seconds,
        stdin_text=stdin_text,
        env=env,
        rows=rows,
        cols=cols,
        scratch=_scratch_root(context),
    )
    _emit_started(context, managed, relative_cwd=relative_cwd, background=True)
    return _await_ready(context, managed, url, ready_timeout, reused=False)


def _exec_handler(
    context: ToolContext,
    arguments: dict[str, Any],
    *,
    force_wait: bool | None = None,
) -> ToolResult:
    context.raise_if_cancelled()
    if arguments.get("ready_url") is not None and force_wait is None:
        return _start_server(context, arguments)
    (
        argv,
        relative_cwd,
        cwd,
        timeout_seconds,
        stdin_text,
        env,
        use_pty,
        rows,
        cols,
    ) = _resolve_command(context, arguments)
    should_wait = bool(arguments.get("wait", True)) if force_wait is None else force_wait
    managed = _store(context).start(
        session_id=context.session_id,
        argv=argv,
        cwd=cwd,
        workspace=context.workspace,
        permission_mode=context.permission_mode,
        permissions=context.services.get("permission_snapshot"),
        environment_policy=context.services.get("environment_policy"),
        timeout_seconds=timeout_seconds,
        stdin_text=stdin_text,
        env=env,
        pty=use_pty,
        rows=rows,
        cols=cols,
        scratch=_scratch_root(context),
    )
    _emit_started(context, managed, relative_cwd=relative_cwd, background=not should_wait)
    if not should_wait:
        snapshot = managed.snapshot(drain_delta=True)
        _emit_snapshot_delta(context, managed, snapshot)
        _emit_exit_once(context, managed, snapshot)
        return _result_from_snapshot(snapshot, content_prefix="Started managed process.")

    # Pipe execution keeps subprocess.run-compatible EOF behavior. PTYs are
    # intentionally left interactive; callers can use wait=false + exec_write.
    if not use_pty:
        managed.close_stdin()
    snapshot = managed.wait(
        cancel_check=lambda: context.cancelled,
        on_output=lambda stdout, stderr: _emit_output(context, managed, stdout, stderr),
    )
    _emit_exit_once(context, managed, snapshot)
    if context.cancelled:
        return ToolResult(
            ok=False,
            content="Command cancelled and its process tree was terminated.",
            data=snapshot.to_dict(),
        )
    return _result_from_snapshot(snapshot)


def _exec_schema(*, include_wait: bool = True) -> dict[str, Any]:
    properties: dict[str, Any] = {
        "argv": {"type": "array", "items": {"type": "string"}, "description":
            "Executable followed by individual literal arguments, without shell quoting. "
            "For an external program use [program, arg1, arg2] directly. Only invoke a shell "
            "for shell syntax; its command text must follow that shell's quoting rules."},
        "cwd": {"type": "string"},
        "stdin": {"type": "string"},
        "env": {"type": "object"},
        "timeout_seconds": {"type": "integer"},
        "pty": {"type": "boolean"},
        "rows": {"type": "integer"},
        "cols": {"type": "integer"},
    }
    if include_wait:
        properties["wait"] = {"type": "boolean"}
        properties["ready_url"] = {"type": "string", "description":
            "Start a dev/preview server: runs in the background and returns once this localhost URL "
            "answers. Reuses the same command already running in this conversation."}
        properties["ready_timeout_seconds"] = {"type": "number"}
        from .verification import VERIFICATION_SCHEMA
        properties["verification"] = VERIFICATION_SCHEMA
    return {
        "type": "object",
        "properties": properties,
        "required": ["argv"],
        "additionalProperties": False,
    }


def exec_tool() -> AgentTool:
    def execute(context, arguments):
        spec = arguments.get("verification")
        if spec is None:
            return _exec_handler(context, arguments)
        from .tools import validate_tool_arguments
        from .verification import VERIFICATION_SCHEMA, subject_snapshot, assess_command
        validate_tool_arguments(VERIFICATION_SCHEMA, spec)
        if (arguments.get("wait", True) is not True or arguments.get("pty", False)
                or arguments.get("ready_url") is not None):
            raise ValueError("exec.verification requires wait=true and pty=false; start the app separately")
        before = subject_snapshot(context, spec["subject_paths"])
        result = _exec_handler(context, arguments)
        try:
            after = subject_snapshot(context, spec["subject_paths"])
        except (ValueError, OSError):
            after = None
        assessment = assess_command(spec, before, after, result)
        return ToolResult(result.ok, result.content + "\nVerification: " + assessment["verdict"]
                          + " (declared exit-code check only).",
                          {**result.data, "verification": assessment})

    return AgentTool(
        name="exec",
        description=(
            "Unified command execution. Executes argv directly with no implicit shell. By default "
            "waits for exit; set wait=false for a long-running or interactive process. Set pty=true "
            "for a real Unix PTY or Windows ConPTY. cwd must stay inside the workspace. Environment "
            "overrides are explicit and secret-like names are rejected. On Windows prefer direct "
            "argv for external programs (for example curl.exe); PowerShell curl can be an "
            "Invoke-WebRequest alias. Do not wrap external argv in cmd /c or powershell -Command "
            "unless shell features are needed. Pass scripts as files for complex shell logic. "
            "For repeatable checks, set verification with case_id, expectation, subject_paths and optional "
            "expected_exit_code. Loom records the actual exit status against the tested source bytes and "
            "marks results stale after source changes. Requires wait=true, pty=false. "
            "To preview a UI, start its dev server once with ready_url (for example "
            "http://127.0.0.1:5173/): the call returns when the URL answers, the server stays up across "
            "edits and turns, and repeating the call reuses it. Reload the page after each edit."
        ),
        input_schema=_exec_schema(include_wait=True),
        handler=execute,
        effect=ToolEffect.SENSITIVE,
        supports_parallel_tool_calls=True,
    )


def exec_wait_tool() -> AgentTool:
    def wait_process(context: ToolContext, arguments: dict[str, Any]) -> ToolResult:
        managed = _store(context).get(
            str(arguments["process_id"]),
            session_id=context.session_id,
        )
        raw_wait = arguments.get("wait_timeout_seconds")
        # Finite jobs already have a lifecycle deadline. Wait on that operation
        # once instead of returning every 30s for another model sampling round.
        wait_seconds = (None if raw_wait is None and managed.timeout_seconds is not None
                        else float(30 if raw_wait is None else raw_wait))
        if wait_seconds is not None and not 0 <= wait_seconds <= _MAX_WAIT_SECONDS:
            raise ValueError(
                f"wait_timeout_seconds must be within 0..{int(_MAX_WAIT_SECONDS)}"
            )
        if wait_seconds == 0:
            snapshot = managed.snapshot(drain_delta=True)
            _emit_snapshot_delta(context, managed, snapshot)
        else:
            snapshot = managed.wait(
                cancel_check=lambda: context.cancelled,
                on_output=lambda stdout, stderr: _emit_output(
                    context,
                    managed,
                    stdout,
                    stderr,
                ),
                wait_timeout_seconds=wait_seconds,
            )
        _emit_exit_once(context, managed, snapshot)
        if context.cancelled:
            return ToolResult(
                ok=False,
                content="Wait cancelled and the process tree was terminated.",
                data=snapshot.to_dict(),
            )
        prefix = (
            "Process is still running after the wait window."
            if snapshot.running
            else "Process exited."
        )
        return _result_from_snapshot(snapshot, content_prefix=prefix)

    return AgentTool(
        name="exec_wait",
        description=(
            "Wait for an existing managed process, streaming newly observed terminal/stdout output. "
            "Omit wait_timeout_seconds for a finite job to await its exit or original lifetime deadline without model polling. "
            "A wait_timeout_seconds window only stops this wait call; the process keeps its original "
            "lifetime timeout."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "process_id": {"type": "string"},
                "wait_timeout_seconds": {"type": "number"},
            },
            "required": ["process_id"],
            "additionalProperties": False,
        },
        handler=wait_process,
        effect=ToolEffect.READ_ONLY,
        supports_parallel_tool_calls=True,
    )


def exec_write_tool() -> AgentTool:
    def write(context: ToolContext, arguments: dict[str, Any]) -> ToolResult:
        managed = _store(context).get(
            str(arguments["process_id"]),
            session_id=context.session_id,
        )
        has_text = "text" in arguments
        has_control = "control" in arguments
        eof = bool(arguments.get("eof", False))
        if sum((has_text, has_control, eof)) != 1:
            raise ValueError("provide exactly one of text, control, or eof=true")
        if has_text:
            text = str(arguments.get("text") or "")
            managed.write_stdin(text)
            content = f"Wrote {len(text)} characters to {managed.process_id}."
        elif has_control:
            control = str(arguments.get("control") or "")
            managed.send_control(control)
            content = f"Sent Ctrl+{control.upper()} to {managed.process_id}."
        else:
            managed.close_stdin()
            content = f"Sent EOF to {managed.process_id}."
        snapshot = managed.snapshot(drain_delta=True)
        _emit_snapshot_delta(context, managed, snapshot)
        _emit_exit_once(context, managed, snapshot)
        return ToolResult(ok=True, content=content, data=snapshot.to_dict())

    return AgentTool(
        name="exec_write",
        description=(
            "Write text, one terminal control character, or EOF to an existing managed process."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "process_id": {"type": "string"},
                "text": {"type": "string"},
                "control": {"type": "string"},
                "eof": {"type": "boolean"},
            },
            "required": ["process_id"],
            "additionalProperties": False,
        },
        handler=write,
        effect=ToolEffect.SENSITIVE,
        supports_parallel_tool_calls=True,
    )


def exec_resize_tool() -> AgentTool:
    def resize(context: ToolContext, arguments: dict[str, Any]) -> ToolResult:
        managed = _store(context).get(
            str(arguments["process_id"]),
            session_id=context.session_id,
        )
        rows, cols = validate_terminal_size(arguments["rows"], arguments["cols"])
        snapshot = managed.resize(rows=rows, cols=cols)
        _emit_snapshot_delta(context, managed, snapshot)
        return ToolResult(
            ok=True,
            content=f"Resized {managed.process_id} PTY to {rows}x{cols}.",
            data=snapshot.to_dict(),
        )

    return AgentTool(
        name="exec_resize",
        description="Resize a real PTY. Fails for pipe-backed processes; resize is never a no-op.",
        input_schema={
            "type": "object",
            "properties": {
                "process_id": {"type": "string"},
                "rows": {"type": "integer"},
                "cols": {"type": "integer"},
            },
            "required": ["process_id", "rows", "cols"],
            "additionalProperties": False,
        },
        handler=resize,
        effect=ToolEffect.SENSITIVE,
    )


def exec_interrupt_tool() -> AgentTool:
    def interrupt(context: ToolContext, arguments: dict[str, Any]) -> ToolResult:
        managed = _store(context).get(
            str(arguments["process_id"]),
            session_id=context.session_id,
        )
        managed.interrupt()
        # An interrupt is a request, not an outcome, and on Windows a ConPTY
        # child often ignores it entirely: writing Ctrl+C into the pty does not
        # raise a console control event. Reporting an unconditional "sent"
        # taught the agent that the process had stopped when it was still
        # running. Look before answering.
        deadline = time.monotonic() + INTERRUPT_SETTLE_SECONDS
        while time.monotonic() < deadline and managed.running:
            time.sleep(0.05)

        snapshot = managed.snapshot(drain_delta=True)
        _emit_snapshot_delta(context, managed, snapshot)
        _emit_exit_once(context, managed, snapshot)
        stopped = not managed.running
        content = (
            f"Interrupted {managed.process_id}."
            if stopped
            else (
                f"Sent an interrupt to {managed.process_id}, but it is still running. "
                "Use exec_terminate to stop it."
            )
        )
        return ToolResult(ok=True, content=content, data=snapshot.to_dict())

    return AgentTool(
        name="exec_interrupt",
        description=(
            "Send Ctrl+C/SIGINT semantics to an existing process without forcing tree termination."
        ),
        input_schema={
            "type": "object",
            "properties": {"process_id": {"type": "string"}},
            "required": ["process_id"],
            "additionalProperties": False,
        },
        handler=interrupt,
        effect=ToolEffect.SENSITIVE,
    )


def exec_terminate_tool() -> AgentTool:
    def terminate(context: ToolContext, arguments: dict[str, Any]) -> ToolResult:
        managed = _store(context).get(
            str(arguments["process_id"]),
            session_id=context.session_id,
        )
        was_running = managed.running
        managed.terminate_tree()
        snapshot = managed.wait(
            on_output=lambda stdout, stderr: _emit_output(context, managed, stdout, stderr)
        )
        _emit_exit_once(context, managed, snapshot)
        content = (
            f"Terminated process tree {managed.process_id}."
            if was_running
            else f"Process {managed.process_id} was already exited; terminate is idempotent."
        )
        return ToolResult(ok=True, content=content, data=snapshot.to_dict())

    return AgentTool(
        name="exec_terminate",
        description="Idempotently terminate the root process and its descendant process tree.",
        input_schema={
            "type": "object",
            "properties": {"process_id": {"type": "string"}},
            "required": ["process_id"],
            "additionalProperties": False,
        },
        handler=terminate,
        effect=ToolEffect.SENSITIVE,
    )


def workspace_command_tool() -> AgentTool:
    return AgentTool(
        name="run_workspace_command",
        description=(
            "Run one command and wait for it to exit. Superseded by exec with wait=true."
        ),
        input_schema=_exec_schema(include_wait=False),
        handler=lambda context, arguments: _exec_handler(
            context,
            arguments,
            force_wait=True,
        ),
        effect=ToolEffect.SENSITIVE,
        supports_parallel_tool_calls=True,
        # One capability, one name in the model's context. These said only
        # "Compatibility alias", and the model chose among ~50 entries by
        # name. Still callable; tool_search matches the exact name.
        exposure=ToolExposure.DEFERRED,
    )


def start_workspace_command_tool() -> AgentTool:
    return AgentTool(
        name="start_workspace_command",
        description=(
            "Start one command without waiting for it to exit. "
            "Superseded by exec with wait=false."
        ),
        input_schema=_exec_schema(include_wait=False),
        handler=lambda context, arguments: _exec_handler(
            context,
            arguments,
            force_wait=False,
        ),
        effect=ToolEffect.SENSITIVE,
        supports_parallel_tool_calls=True,
        # One capability, one name in the model's context. These said only
        # "Compatibility alias", and the model chose among ~50 entries by
        # name. Still callable; tool_search matches the exact name.
        exposure=ToolExposure.DEFERRED,
    )


def poll_workspace_process_tool() -> AgentTool:
    def poll(context: ToolContext, arguments: dict[str, Any]) -> ToolResult:
        managed = _store(context).get(
            str(arguments["process_id"]),
            session_id=context.session_id,
        )
        snapshot = managed.snapshot(drain_delta=True)
        _emit_snapshot_delta(context, managed, snapshot)
        _emit_exit_once(context, managed, snapshot)
        content = f"process={snapshot.process_id} status={snapshot.state.value}"
        if snapshot.stdout_delta:
            label = "terminal delta" if snapshot.pty else "stdout delta"
            content += f"\n{label}:\n{snapshot.stdout_delta}"
        if snapshot.stderr_delta:
            content += f"\nstderr delta:\n{snapshot.stderr_delta}"
        if snapshot.returncode is not None:
            content += f"\nexit={snapshot.returncode}"
        return ToolResult(ok=True, content=content, data=snapshot.to_dict())

    return AgentTool(
        name="poll_workspace_process",
        description=(
            "Take a non-blocking snapshot of a running managed process and drain its "
            "buffered output. Superseded by exec_wait with wait_timeout_seconds=0."
        ),
        input_schema={
            "type": "object",
            "properties": {"process_id": {"type": "string"}},
            "required": ["process_id"],
            "additionalProperties": False,
        },
        handler=poll,
        effect=ToolEffect.READ_ONLY,
        supports_parallel_tool_calls=True,
        # One capability, one name in the model's context. These said only
        # "Compatibility alias", and the model chose among ~50 entries by
        # name. Still callable; tool_search matches the exact name.
        exposure=ToolExposure.DEFERRED,
    )


def list_workspace_processes_tool() -> AgentTool:
    def list_processes(context: ToolContext, _arguments: dict[str, Any]) -> ToolResult:
        snapshots = _store(context).list_for_session(context.session_id)
        rows = [snapshot.to_dict() for snapshot in snapshots]
        return ToolResult(
            ok=True,
            content=f"{len(rows)} managed processes for this Loom session.",
            data={"processes": rows},
        )

    return AgentTool(
        name="list_workspace_processes",
        description="List managed command processes owned by the current Loom session.",
        input_schema={"type": "object", "properties": {}, "additionalProperties": False},
        handler=list_processes,
        effect=ToolEffect.READ_ONLY,
        supports_parallel_tool_calls=True,
    )


def write_workspace_process_tool() -> AgentTool:
    unified = exec_write_tool()
    return AgentTool(
        name="write_workspace_process",
        description=(
            "Write text to the stdin of a running managed process. Superseded by exec_write."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "process_id": {"type": "string"},
                "text": {"type": "string"},
            },
            "required": ["process_id", "text"],
            "additionalProperties": False,
        },
        handler=unified.handler,
        effect=ToolEffect.SENSITIVE,
        supports_parallel_tool_calls=True,
        # One capability, one name in the model's context. These said only
        # "Compatibility alias", and the model chose among ~50 entries by
        # name. Still callable; tool_search matches the exact name.
        exposure=ToolExposure.DEFERRED,
    )


def interrupt_workspace_process_tool() -> AgentTool:
    unified = exec_interrupt_tool()
    return AgentTool(
        name="interrupt_workspace_process",
        description=(
            "Send Ctrl+C/SIGINT to a running managed process. Superseded by exec_interrupt."
        ),
        input_schema=unified.input_schema,
        handler=unified.handler,
        effect=ToolEffect.SENSITIVE,
        # One capability, one name in the model's context. These said only
        # "Compatibility alias", and the model chose among ~50 entries by
        # name. Still callable; tool_search matches the exact name.
        exposure=ToolExposure.DEFERRED,
    )


def terminate_workspace_process_tool() -> AgentTool:
    unified = exec_terminate_tool()
    return AgentTool(
        name="terminate_workspace_process",
        description=(
            "Terminate a running managed process and its descendants. "
            "Superseded by exec_terminate."
        ),
        input_schema=unified.input_schema,
        handler=unified.handler,
        effect=ToolEffect.SENSITIVE,
        # One capability, one name in the model's context. These said only
        # "Compatibility alias", and the model chose among ~50 entries by
        # name. Still callable; tool_search matches the exact name.
        exposure=ToolExposure.DEFERRED,
    )


def managed_process_tools() -> tuple[AgentTool, ...]:
    return (
        exec_tool(),
        exec_wait_tool(),
        exec_write_tool(),
        exec_resize_tool(),
        exec_interrupt_tool(),
        exec_terminate_tool(),
        workspace_command_tool(),
        start_workspace_command_tool(),
        poll_workspace_process_tool(),
        list_workspace_processes_tool(),
        write_workspace_process_tool(),
        interrupt_workspace_process_tool(),
        terminate_workspace_process_tool(),
    )


__all__ = [
    "exec_interrupt_tool",
    "exec_resize_tool",
    "exec_terminate_tool",
    "exec_tool",
    "exec_wait_tool",
    "exec_write_tool",
    "interrupt_workspace_process_tool",
    "list_workspace_processes_tool",
    "managed_process_tools",
    "poll_workspace_process_tool",
    "start_workspace_command_tool",
    "terminate_workspace_process_tool",
    "workspace_command_tool",
    "write_workspace_process_tool",
]
