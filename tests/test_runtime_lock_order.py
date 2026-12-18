"""A turn committing a model response and the app server asking whether a turn is active must not deadlock.

The turn holds the runtime's _active_tokens_guard while it commits a response, and committing notifies observers
that take the app server's _guard. The project runner holds that _guard while it asks _is_active. If asking took
the runtime guard too, each thread would wait for the lock the other holds (seen as a CI hang in
test_project_admission).
"""
from __future__ import annotations

import threading
from pathlib import Path

from app.agent_runtime import DurableAgentRuntime, FileAgentSessionStore, PermissionMode, ToolRegistry
from app.app_server import LoomAppServerService


class _UnusedPlatform:
    def execute_chat(self, _profile_id, _request):  # pragma: no cover - no model call is made
        raise AssertionError("no model call expected")


def _service(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = FileAgentSessionStore(tmp_path / "home")
    runtime = DurableAgentRuntime(platform=_UnusedPlatform(), store=store, tools=ToolRegistry(()),
                                  default_permission_mode=PermissionMode.WORKSPACE, auto_drain_queue=False)
    service = LoomAppServerService(runtime=runtime, store=store, model="test-model", default_workspace=workspace,
                                   default_permission_mode=PermissionMode.WORKSPACE)
    return service, runtime


def test_commit_notification_and_active_check_take_the_two_locks_in_either_order(tmp_path: Path) -> None:
    service, runtime = _service(tmp_path)
    deadlocked = False
    try:
        committing, asking = threading.Event(), threading.Event()
        finished = {"commit": threading.Event(), "ask": threading.Event()}

        def commit_turn() -> None:
            # The shape of TurnRunner's guarded commit: runtime guard held, then an observer notifies.
            with runtime._active_tokens_guard:
                committing.set()
                asking.wait(5)
                service._notify("thread/status", {"threadId": "s"})
            finished["commit"].set()

        def project_dispatch() -> None:
            # The shape of ProjectService.dispatch: server guard held, then ask whether the turn is active.
            with service._guard:
                asking.set()
                committing.wait(5)
                service._is_active("s")
                runtime.is_paused("s")
            finished["ask"].set()

        threads = [threading.Thread(target=commit_turn, daemon=True), threading.Thread(target=project_dispatch, daemon=True)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)
        deadlocked = not (finished["ask"].is_set() and finished["commit"].is_set())
        assert not deadlocked, "the two threads deadlocked"
    finally:
        if not deadlocked:  # closing needs the runtime guard a deadlocked thread still holds
            runtime.close()
