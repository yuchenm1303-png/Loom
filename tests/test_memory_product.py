from __future__ import annotations

import json
import threading
import time

from app.agent_runtime import (
    AgentRuntime,
    AgentStatus,
    FileAgentSessionStore,
    MemoryCandidate,
    MemoryCategory,
    MemoryScope,
    SandboxManager,
    SandboxPolicy,
    ToolContext,
)
from app.agent_runtime.workspace_tools import loom_default_tools
from app.ai import AGENT_FAST_ROLE, ModelResponse, ModelUsage
from app.app_server import PROTOCOL_VERSION
from app.app_server_project_move import (
    ProjectMovableLoomAppServerService,
    ProjectMovableLoomRpcController,
)
from app.settings import LoomSettingsStore, SETTINGS_UPDATE_PREFIX


class ScriptedPlatform:
    def __init__(self, responses=()):
        self.responses = list(responses)
        self.requests = []
        self._lock = threading.Lock()

    def execute_chat(self, profile_id, request):
        with self._lock:
            self.requests.append((profile_id, request))
            if not self.responses:
                raise AssertionError("scripted platform ran out of responses")
            return self.responses.pop(0)


def _memory_payload() -> str:
    return json.dumps(
        {
            "summary": "Testing convention.",
            "memories": [
                {
                    "text": "This workspace uses pytest for its test suite.",
                    "scope": "workspace",
                    "category": "decision",
                    "importance": 4,
                    "evidence": "User chose pytest for this workspace.",
                }
            ],
        }
    )


def _wait_until(predicate, *, timeout=3.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.01)
    raise AssertionError("condition did not become true before timeout")


def _runtime(tmp_path, platform, **kwargs):
    store = FileAgentSessionStore(tmp_path / "home")
    runtime = AgentRuntime(
        platform=platform,
        store=store,
        tools=loom_default_tools(),
        sandbox_manager=SandboxManager(policy=SandboxPolicy.OFF),
        auto_configure_web_search=False,
        **kwargs,
    )
    return runtime, store


def _initialize(controller):
    response = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": PROTOCOL_VERSION,
                "clientInfo": {"name": "memory-product-test", "version": "1"},
            },
        }
    )
    assert response is not None
    return response["result"]


def test_memory_settings_are_typed_durable_and_legacy_compatible(tmp_path):
    settings = LoomSettingsStore(tmp_path / "home")
    snapshot = settings.snapshot()
    assert snapshot["schemaVersion"] == 2
    assert snapshot["memory"] == {
        "enabled": True,
        "autoExtract": True,
        "semanticAuto": True,
        "idleSeconds": 45,
    }

    snapshot = settings.set_value("memory.enabled", False)
    assert snapshot["memory"]["enabled"] is False
    snapshot = settings.set_value("memory.idleSeconds", 12)
    assert snapshot["memory"]["idleSeconds"] == 12

    envelope = SETTINGS_UPDATE_PREFIX + json.dumps(
        {"path": "memory.semanticAuto", "value": False}
    )
    snapshot = settings.set_capability(envelope, True)
    assert snapshot["memory"]["semanticAuto"] is False

    reloaded = LoomSettingsStore(tmp_path / "home").snapshot()
    assert reloaded["memory"]["enabled"] is False
    assert reloaded["memory"]["idleSeconds"] == 12
    assert reloaded["memory"]["semanticAuto"] is False


def test_disabling_memory_stops_generation_and_reenable_recovers_backlog(tmp_path):
    platform = ScriptedPlatform(
        [
            ModelResponse(text="foreground done", usage=ModelUsage(5, 2, 7)),
            ModelResponse(text=_memory_payload(), usage=ModelUsage(12, 8, 20)),
        ]
    )
    runtime, _store = _runtime(
        tmp_path,
        platform,
        memory_enabled=False,
        memory_auto_extract=True,
        memory_idle_seconds=0.01,
        memory_semantic_auto=False,
    )
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    session = runtime.create_session(AGENT_FAST_ROLE.role_id, workspace_dir=workspace)

    first = runtime.start_turn(session.session_id, "Use pytest for this workspace.")
    assert first.status is AgentStatus.COMPLETED
    time.sleep(0.08)
    assert len(platform.requests) == 1
    assert runtime.memory_store.counts(workspace=workspace)["total"] == 0

    configured = runtime.configure_memory(memory_enabled=True)
    assert configured["enabled"] is True
    _wait_until(lambda: runtime.memory_store.counts(workspace=workspace)["total"] == 1)
    assert len(platform.requests) == 2
    runtime.close()


def test_memory_rpc_and_live_settings_manage_existing_memory_when_disabled(tmp_path):
    platform = ScriptedPlatform([])
    runtime, store = _runtime(
        tmp_path,
        platform,
        memory_auto_extract=False,
        memory_semantic_auto=False,
    )
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    session = runtime.create_session(AGENT_FAST_ROLE.role_id, workspace_dir=workspace)

    runtime.memory_store.add_extraction(
        source_session_id=session.session_id,
        source_turn_id="seed",
        workspace=workspace,
        summary="seed",
        candidates=(
            MemoryCandidate(
                text="This workspace uses pytest.",
                scope=MemoryScope.WORKSPACE,
                category=MemoryCategory.DECISION,
                importance=4,
                evidence="User selected pytest.",
            ),
        ),
    )
    record = runtime.memory_store.consolidate_pending()[0]

    # Persist disabled automation before service startup so settings -> runtime
    # synchronization is tested rather than constructor-only flags.
    settings = LoomSettingsStore(tmp_path / "home")
    settings.set_value("memory.autoExtract", False)
    settings.set_value("memory.semanticAuto", False)

    service = ProjectMovableLoomAppServerService(
        runtime=runtime,
        store=store,
        model="test-model",
        default_workspace=workspace,
    )
    controller = ProjectMovableLoomRpcController(service)
    initialized = _initialize(controller)
    assert initialized["capabilities"]["memory"]["read"] is True
    assert runtime.memory_auto_extract is False
    assert runtime.memory_semantic_auto is False

    listed = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "memory/list",
            "params": {"threadId": session.session_id},
        }
    )
    assert listed["result"]["memories"][0]["memory_id"] == record.memory_id

    searched = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "memory/search",
            "params": {"threadId": session.session_id, "query": "pytest"},
        }
    )
    assert searched["result"]["memories"][0]["memory_id"] == record.memory_id

    read = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 4,
            "method": "memory/read",
            "params": {"threadId": session.session_id, "memoryId": record.memory_id},
        }
    )
    assert read["result"]["memory"]["memory_id"] == record.memory_id
    assert read["result"]["evidence"][0]["excerpt"] == "User selected pytest."

    disabled = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 5,
            "method": "settings/set",
            "params": {"path": "memory.enabled", "value": False},
        }
    )
    assert disabled["result"]["settings"]["memory"]["enabled"] is False
    assert runtime.memory_enabled is False

    # Model-side tools are blocked, while the management RPC remains available.
    search_tool = runtime.tools.get("search_memory")
    assert search_tool is not None
    model_result = search_tool.handler(
        ToolContext(
            session_id=session.session_id,
            turn_id="test",
            workspace=workspace,
        ),
        {"query": "pytest"},
    )
    assert model_result.ok is False
    assert model_result.data == {"enabled": False}

    still_listed = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 6,
            "method": "memory/list",
            "params": {"threadId": session.session_id},
        }
    )
    assert still_listed["result"]["memories"][0]["memory_id"] == record.memory_id

    status = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 7,
            "method": "memory/status",
            "params": {"threadId": session.session_id},
        }
    )
    assert status["result"]["memory"]["enabled"] is False

    forgotten = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 8,
            "method": "memory/forget",
            "params": {"threadId": session.session_id, "memoryId": record.memory_id},
        }
    )
    assert forgotten["result"]["forgotten"] is True
    assert runtime.memory_store.get(record.memory_id) is None
    runtime.close()


def test_project_memory_rpc_exposes_only_workspace_scoped_memory(tmp_path):
    platform = ScriptedPlatform([])
    runtime, store = _runtime(
        tmp_path,
        platform,
        memory_auto_extract=False,
        memory_semantic_auto=False,
    )
    workspace = tmp_path / "project"
    workspace.mkdir()
    session = runtime.create_session(AGENT_FAST_ROLE.role_id, workspace_dir=workspace)

    runtime.memory_store.add_extraction(
        source_session_id=session.session_id,
        source_turn_id="seed",
        workspace=workspace,
        summary="project memory seed",
        candidates=(
            MemoryCandidate(
                text="This project deploys from GitHub main.",
                scope=MemoryScope.WORKSPACE,
                category=MemoryCategory.DECISION,
                importance=5,
                evidence="User chose GitHub main as the deployment source.",
            ),
            MemoryCandidate(
                text="The user prefers concise answers everywhere.",
                scope=MemoryScope.GLOBAL,
                category=MemoryCategory.PREFERENCE,
                importance=3,
                evidence="User stated a global response preference.",
            ),
        ),
    )
    records = runtime.memory_store.consolidate_pending()
    workspace_record = next(record for record in records if record.scope is MemoryScope.WORKSPACE)
    global_record = next(record for record in records if record.scope is MemoryScope.GLOBAL)

    service = ProjectMovableLoomAppServerService(
        runtime=runtime,
        store=store,
        model="test-model",
        default_workspace=workspace,
    )
    project = service.project_create({"root": str(workspace)})["project"]
    controller = ProjectMovableLoomRpcController(service)
    initialized = _initialize(controller)
    assert initialized["capabilities"]["projects"]["memory"] is True

    status = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 20,
            "method": "project/memory_status",
            "params": {"projectId": project["id"]},
        }
    )
    assert status["result"]["memory"]["total"] == 1
    assert status["result"]["memory"]["categories"] == {"decision": 1}

    listed = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 21,
            "method": "project/memory_list",
            "params": {"projectId": project["id"], "limit": 50},
        }
    )
    ids = [item["memory_id"] for item in listed["result"]["memories"]]
    assert ids == [workspace_record.memory_id]
    assert global_record.memory_id not in ids

    searched = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 22,
            "method": "project/memory_search",
            "params": {"projectId": project["id"], "query": "GitHub"},
        }
    )
    assert [item["memory_id"] for item in searched["result"]["memories"]] == [
        workspace_record.memory_id
    ]

    global_search = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 23,
            "method": "project/memory_search",
            "params": {"projectId": project["id"], "query": "concise"},
        }
    )
    assert global_search["result"]["memories"] == []

    read = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 24,
            "method": "project/memory_read",
            "params": {"projectId": project["id"], "memoryId": workspace_record.memory_id},
        }
    )
    assert read["result"]["memory"]["text"] == "This project deploys from GitHub main."
    assert read["result"]["evidence"][0]["excerpt"] == (
        "User chose GitHub main as the deployment source."
    )

    hidden_global = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 25,
            "method": "project/memory_read",
            "params": {"projectId": project["id"], "memoryId": global_record.memory_id},
        }
    )
    assert hidden_global["error"]["code"] == -32044

    forgotten = controller.handle(
        {
            "jsonrpc": "2.0",
            "id": 26,
            "method": "project/memory_forget",
            "params": {"projectId": project["id"], "memoryId": workspace_record.memory_id},
        }
    )
    assert forgotten["result"]["forgotten"] is True
    assert runtime.memory_store.get(workspace_record.memory_id) is None
    assert runtime.memory_store.get(global_record.memory_id) is not None
    runtime.close()


def test_background_extraction_waits_while_any_turn_is_running(tmp_path):
    # At Host start the backlog once extracted memory from ~30 old conversations during the
    # user's turn, on the same provider and process. Background work now yields to a live turn.
    platform = ScriptedPlatform(
        [
            ModelResponse(text="foreground done", usage=ModelUsage(5, 2, 7)),
            ModelResponse(text=_memory_payload(), usage=ModelUsage(12, 8, 20)),
        ]
    )
    runtime, _store = _runtime(
        tmp_path,
        platform,
        memory_enabled=True,
        memory_auto_extract=False,
        memory_semantic_auto=False,
    )
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    session = runtime.create_session(AGENT_FAST_ROLE.role_id, workspace_dir=workspace)
    assert runtime.start_turn(session.session_id, "Use pytest for this workspace.").status is AgentStatus.COMPLETED
    runtime.memory_auto_extract = True
    scheduled = []

    class Pipeline:
        def schedule(self, session_id, *, delay=None):
            scheduled.append((session_id, delay))

    runtime._memory_pipeline = Pipeline()
    with runtime._active_tokens_guard:
        runtime._active_tokens["another-conversation"] = object()
    try:
        runtime._process_memory_session(session.session_id)
        assert len(platform.requests) == 1
        assert [sid for sid, _ in scheduled] == [session.session_id]
        assert scheduled[0][1] >= 1.0
    finally:
        with runtime._active_tokens_guard:
            runtime._active_tokens.pop("another-conversation", None)
    runtime._process_memory_session(session.session_id)
    assert len(platform.requests) == 2
    assert runtime.memory_store.counts(workspace=workspace)["total"] == 1
    runtime._memory_pipeline = None
    runtime.close()


class _RetryQueue:
    def __init__(self):
        self.calls = []

    def schedule(self, key, *, delay=None):
        self.calls.append((key, delay))

    def pending_count(self):
        return 0

    def stop(self):
        pass


def test_extraction_stops_after_three_failures_until_a_new_turn(tmp_path, monkeypatch):
    platform = ScriptedPlatform([
        ModelResponse(text="done"), ModelResponse(text="done"), ModelResponse(text=_memory_payload()),
    ])
    runtime, _ = _runtime(tmp_path, platform, memory_enabled=True, memory_auto_extract=False,
                          memory_semantic_auto=False)
    session = runtime.create_session(AGENT_FAST_ROLE.role_id, workspace_dir=tmp_path)
    sid = session.session_id
    assert runtime.start_turn(sid, "Use pytest.").status is AgentStatus.COMPLETED
    queue = _RetryQueue()
    runtime._memory_pipeline = queue
    runtime.memory_auto_extract = True
    attempts = []

    def invalid(**kwargs):
        attempts.append(kwargs["source_turn_id"])
        raise ValueError("invalid JSON")

    with monkeypatch.context() as patch:
        patch.setattr(runtime, "_perform_memory_extraction", invalid)
        for _ in range(4):
            with runtime.memory_store._lock, runtime.memory_store._connect() as db:
                db.execute("UPDATE memory_thread_state SET retry_at = 0 WHERE session_id = ?", (sid,))
            runtime._process_memory_session(sid)
        runtime._schedule_memory_backlog(queue)
        assert len(attempts) == 3
        assert queue.calls == [(sid, 5.0), (sid, 10.0)]
        assert runtime.memory_status(sid)["extraction_paused"]
        state = runtime.memory_store.thread_state(sid)
        assert not state.last_event_id and state.retry_at == 0 and state.last_error == "invalid JSON"

    assert runtime.start_turn(sid, "Use pytest for this workspace.").status is AgentStatus.COMPLETED
    runtime._process_memory_session(sid)
    state = runtime.memory_store.thread_state(sid)
    assert state.last_event_id and state.failure_count == 0 and not state.failed_terminal_id
    runtime.close()


def test_semantic_budget_survives_duplicate_delivery_and_restart(tmp_path, monkeypatch):
    from app.agent_runtime.memory_semantic import MemorySemanticStore

    runtime, _ = _runtime(tmp_path, ScriptedPlatform(), memory_enabled=True,
                          memory_auto_extract=False, memory_semantic_auto=False)
    runtime.memory_semantic_auto = True
    queue = _RetryQueue()
    runtime._semantic_pipeline = queue
    store = runtime.memory_semantic_store
    store.enqueue("bad", "session")

    def invalid(*args, **kwargs):
        raise ValueError("crosses scope")

    monkeypatch.setattr(store, "bundle", invalid)
    for _ in range(4):
        with runtime.memory_store._lock, runtime.memory_store._connect() as db:
            db.execute("UPDATE memory_semantic_jobs SET retry_at = 0 WHERE extraction_id = 'bad'")
        runtime._process_semantic_job("bad")
    assert queue.calls == [("bad", 10.0), ("bad", 20.0)]
    job = store.job("bad")
    assert job.status == "paused" and job.attempts == 3 and job.retry_at == 0
    assert job.last_error == "crosses scope"
    assert not store.enqueue("bad", "session")
    for key in ("old", "interrupted", "fresh"):
        store.enqueue(key, "session")
    with runtime.memory_store._lock, runtime.memory_store._connect() as db:
        db.execute("UPDATE memory_semantic_jobs SET status='retry', attempts=439 WHERE extraction_id='old'")
        db.execute("UPDATE memory_semantic_jobs SET status='running', attempts=3 WHERE extraction_id='interrupted'")
    assert store.claim("old") is None
    resumed = MemorySemanticStore(runtime.memory_store)
    assert resumed.counts()["paused"] == 3
    assert [job.extraction_id for job in resumed.scheduled_jobs()] == ["fresh"]
    assert resumed.claim("bad") is None and resumed.claim("fresh").attempts == 1
    runtime.close()
