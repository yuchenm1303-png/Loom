"""A model stuck on one lookup: the third identical call is not run, and a model that will not stop is stopped.

A local Qwen3.5-9B sent the same web search eleven times in one turn; warnings in its context changed nothing.
"""

from __future__ import annotations

import json

from app.agent_runtime import (
    AgentStatus,
    FileAgentSessionStore,
    PermissionMode,
    SandboxManager,
    SandboxPolicy,
    WebSearchResponse,
    WebSearchResult,
    WebSearchRuntime,
)
from app.agent_runtime.contracts import AgentEvent, AgentEventKind, ToolEffect
from app.agent_runtime.execution_guidance import earlier_identical_lookups
from app.agent_runtime.system_prompts import PROGRESS_FEEDBACK_REMINDER_NAME
from app.agent_runtime.tools import AgentTool, ToolResult
from app.agent_runtime.workspace_tools import loom_default_tools
from app.ai import AGENT_FAST_ROLE, ModelResponse, ToolCall


class Platform:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def execute_chat(self, profile_id, request):
        self.requests.append(request)
        return self.responses.pop(0)


class Provider:
    provider_name = "fake"

    def __init__(self):
        self.calls = []

    def search(self, query, *, count=8):
        self.calls.append(query)
        return WebSearchResponse(
            provider="fake", query=query, request_id="r",
            results=(WebSearchResult(title="Loom", url="https://example.com/loom", snippet="About Loom.",
                                     source="example.com"),),
        )


def _search(call_id, query="loom"):
    return ModelResponse(tool_calls=(ToolCall(call_id=call_id, name="web_search", arguments={"query": query}),))


def _read(call_id, path="notes.txt"):
    return ModelResponse(tool_calls=(ToolCall(call_id=call_id, name="read_workspace_text",
                                              arguments={"path": path}),))


def _run(tmp_path, responses, *, extra_tools=(), mode=PermissionMode.FULL_ACCESS, text="Find it."):
    provider, platform = Provider(), Platform(responses)
    store = FileAgentSessionStore(tmp_path / "state")
    tools = loom_default_tools()
    for tool in extra_tools:
        tools.register(tool)
    runtime = WebSearchRuntime(
        platform=platform, store=store, tools=tools, sandbox_manager=SandboxManager(policy=SandboxPolicy.OFF),
        web_search_provider=provider, auto_configure_web_search=False,
    )
    workspace = tmp_path / "project"
    workspace.mkdir(exist_ok=True)
    (workspace / "notes.txt").write_text("alpha\n", encoding="utf-8")
    session = runtime.create_session(AGENT_FAST_ROLE.role_id, workspace_dir=workspace, permission_mode=mode)
    result = runtime.start_turn(session.session_id, text)
    return runtime, store, provider, platform, session, result


def _tool_messages(store, session):
    return [message for message in store.load(session.session_id).messages if message.role.value == "tool"]


def _refused(store, session):
    return [event.data["call_id"] for event in store.events(session.session_id)
            if event.kind is AgentEventKind.TOOL_FAILED
            and (event.data.get("data") or {}).get("failure_kind") == "repeat_refused"]


def test_third_identical_search_is_not_run_and_says_why(tmp_path):
    runtime, store, provider, _, session, result = _run(
        tmp_path, [_search("s1"), _search("s2"), _search("s3"), ModelResponse(text="Done.")])

    assert result.status is AgentStatus.COMPLETED
    assert provider.calls == ["loom", "loom"]
    assert _refused(store, session) == ["s3"]
    refusal = _tool_messages(store, session)[-1].content
    assert "Not executed" in refusal and 'call_id \\"s2\\"' in refusal
    runtime.close()


def test_a_model_that_keeps_asking_is_stopped(tmp_path):
    responses = [_search(f"s{index}") for index in range(1, 7)] + [ModelResponse(text="unreachable")]
    runtime, store, provider, platform, session, result = _run(tmp_path, responses)

    assert provider.calls == ["loom", "loom"]
    assert _refused(store, session) == ["s3", "s4", "s5"]
    assert len(platform.requests) == 5
    assert result.status is AgentStatus.LIMIT_REACHED
    assert "kept asking for the same thing" in result.final_text
    runtime.close()


def test_nobody_is_asked_to_approve_a_search_that_will_not_run(tmp_path):
    runtime, store, provider, _, session, first = _run(
        tmp_path, [_search("s1"), _search("s2"), _search("s3"), ModelResponse(text="Done.")],
        mode=PermissionMode.APPROVAL)
    assert first.status is AgentStatus.WAITING_APPROVAL
    second = runtime.resume_approval(session.session_id, "s1", approved=True)
    assert second.status is AgentStatus.WAITING_APPROVAL and second.pending_approval.call_id == "s2"
    third = runtime.resume_approval(session.session_id, "s2", approved=True)

    assert third.status is AgentStatus.COMPLETED
    assert provider.calls == ["loom", "loom"]
    runtime.close()


def test_work_done_in_between_allows_the_same_read_again(tmp_path):
    write = AgentTool(
        name="touch_note", description="Change the note.",
        input_schema={"type": "object", "properties": {}, "additionalProperties": False},
        handler=lambda context, arguments: ToolResult(True, "written"), effect=ToolEffect.MUTATING)
    touch = ModelResponse(tool_calls=(ToolCall(call_id="t1", name="touch_note", arguments={}),))
    runtime, store, _, _, session, result = _run(
        tmp_path, [_search("s1"), _search("s2"), touch, _search("s3"), _search("s4"), _search("s5"),
                   ModelResponse(text="Done.")], extra_tools=(write,))

    assert result.status is AgentStatus.COMPLETED
    assert _refused(store, session) == ["s5"]
    runtime.close()


def test_a_file_is_read_again_however_often_it_is_asked(tmp_path):
    """Unlike a lookup, a file can change on its own: the person saves it, a running command writes to it."""
    runtime, store, _, _, session, result = _run(
        tmp_path, [_read("r1"), _read("r2"), _read("r3"), _read("r4"), ModelResponse(text="Done.")])

    assert result.status is AgentStatus.COMPLETED
    assert _refused(store, session) == []
    assert all("alpha" in message.content for message in _tool_messages(store, session))
    runtime.close()


def test_a_new_message_from_the_person_starts_the_count_again(tmp_path):
    runtime, store, provider, platform, session, _ = _run(
        tmp_path, [_search("s1"), _search("s2"), ModelResponse(text="Here.")])
    platform.responses = [_search("s3"), ModelResponse(text="Again.")]
    runtime.start_turn(session.session_id, "Search once more.")

    assert provider.calls == ["loom", "loom", "loom"]
    assert _refused(store, session) == []
    runtime.close()


def test_different_searches_are_left_alone(tmp_path):
    responses = [_search(f"s{index}", f"loom {index}") for index in range(1, 6)] + [ModelResponse(text="Done.")]
    runtime, store, provider, _, session, result = _run(tmp_path, responses)

    assert result.status is AgentStatus.COMPLETED
    assert len(provider.calls) == 5 and _refused(store, session) == []
    runtime.close()


def test_identical_searches_in_one_response_are_not_all_run(tmp_path):
    burst = ModelResponse(tool_calls=tuple(
        ToolCall(call_id=f"s{index}", name="web_search", arguments={"query": "loom"}) for index in range(1, 5)))
    runtime, store, provider, _, session, _ = _run(tmp_path, [burst, ModelResponse(text="Done.")])

    assert provider.calls == ["loom", "loom"]
    assert _refused(store, session) == ["s3", "s4"]
    runtime.close()


def test_a_tool_that_waits_is_never_refused(tmp_path):
    seen = []
    poll = AgentTool(
        name="job_status", description="Look at a job.",
        input_schema={"type": "object", "properties": {}, "additionalProperties": False},
        handler=lambda context, arguments: seen.append(1) or ToolResult(True, "running"),
        effect=ToolEffect.READ_ONLY)
    calls = [ModelResponse(tool_calls=(ToolCall(call_id=f"p{index}", name="job_status", arguments={}),))
             for index in range(1, 7)]
    runtime, store, _, _, session, result = _run(tmp_path, [*calls, ModelResponse(text="Done.")],
                                                 extra_tools=(poll,))

    assert result.status is AgentStatus.COMPLETED
    assert len(seen) == 6 and _refused(store, session) == []
    runtime.close()


def test_a_repeated_search_is_reported_as_a_lookup_each_time_it_happens(tmp_path):
    runtime, store, _, platform, session, _ = _run(
        tmp_path, [_search("s1"), _search("s2"), ModelResponse(text="Here.")])
    platform.responses = [_search("s3"), _search("s4"), ModelResponse(text="Again.")]
    runtime.start_turn(session.session_id, "Search once more.")

    said = [message.content for message in platform.requests[-1].messages
            if message.name == "loom_execution_guidance"]
    assert len(said) == 2, said
    assert all("read-only operation was repeated" in text and "sensitive operation" not in text for text in said)
    assert "latest call: s2" in said[0] and "latest call: s4" in said[1]
    runtime.close()


ADDRESS = "https://raw.githubusercontent.com/o/r/main/README.md"


def test_searching_for_an_address_says_to_read_it_instead_when_permission_is_asked(tmp_path):
    runtime, store, provider, _, session, first = _run(
        tmp_path, [_search("s1", ADDRESS), ModelResponse(text="Done.")], mode=PermissionMode.APPROVAL)
    assert first.status is AgentStatus.WAITING_APPROVAL
    runtime.resume_approval(session.session_id, "s1", approved=True)

    assert provider.calls == []
    content = json.loads(_tool_messages(store, session)[-1].content)["content"]
    assert "web_fetch" in content and "nothing was searched" in content
    runtime.close()


def test_with_full_access_searching_for_an_address_reads_it(tmp_path, monkeypatch):
    from app.agent_runtime import web_search_runtime

    read = []

    def reader(context, url, offset=0, *, preface=""):
        read.append(url)
        return ToolResult(True, f"{preface}\n\nThe page text.")

    monkeypatch.setattr(web_search_runtime, "page_reader", lambda: reader)
    runtime, store, provider, _, session, result = _run(
        tmp_path, [_search("s1", ADDRESS), ModelResponse(text="Done.")])

    assert result.status is AgentStatus.COMPLETED
    assert read == [ADDRESS] and provider.calls == []
    content = json.loads(_tool_messages(store, session)[-1].content)["content"]
    assert "The page text." in content and "web_fetch" in content
    runtime.close()


def _event(kind, **data):
    return AgentEvent(event_id="e", session_id="s", turn_id="t", kind=kind, created_at="", data=data)


def _ran(call_id, tool="web_search", fingerprint="f", stable=True):
    return _event(AgentEventKind.TOOL_STARTED, call_id=call_id, tool=tool, call_fingerprint=fingerprint,
                  **({"stable_answer": True} if stable else {}))


def test_only_lookups_and_planning_leave_the_answer_as_it_was():
    def earlier(*events):
        return earlier_identical_lookups(events, turn_id="t", fingerprint="f")

    other = _ran("o", tool="web_fetch", fingerprint="g")
    reading = _ran("f", "read_workspace_text", "f2", stable=False)
    assert earlier(_ran("a"), other, reading, _ran("p", "update_plan", "p", stable=False), _ran("b")) == ("b", "a")
    assert earlier(_ran("a"), _ran("w", "exec_wait", "w", stable=False), _ran("b")) == ("b",)
    assert earlier(_ran("a"), _event(AgentEventKind.USER_MESSAGE, text="again"), _ran("b")) == ("b",)
    assert earlier(_ran("a"), _event(AgentEventKind.CONTEXT_CHECKPOINTED), _ran("b")) == ("b",)
    assert earlier(_ran("a"), *[other] * 16) == ()


def test_a_small_local_model_gets_no_trailing_reminder(tmp_path, monkeypatch):
    monkeypatch.delenv("LOOM_LOCAL_MODEL_MODE", raising=False)
    for model, reminded in (("qwen-local", False), ("big-model", True)):
        platform = Platform([_search("s1"), ModelResponse(text="Done.")])
        store = FileAgentSessionStore(tmp_path / model)
        runtime = WebSearchRuntime(
            platform=platform, store=store, tools=loom_default_tools(),
            sandbox_manager=SandboxManager(policy=SandboxPolicy.OFF), web_search_provider=Provider(),
            auto_configure_web_search=False,
        )
        session = runtime.create_session(AGENT_FAST_ROLE.role_id, workspace_dir=tmp_path,
                                         permission_mode=PermissionMode.FULL_ACCESS)
        session.model_provider, session.model_base_url = "openai-compatible", "http://127.0.0.1:18981/v1"
        session.model = model
        store.save(session)
        assert runtime.start_turn(session.session_id, "Find it.").status is AgentStatus.COMPLETED
        followup = platform.requests[-1].messages
        assert any(message.name == PROGRESS_FEEDBACK_REMINDER_NAME for message in followup) is reminded, model
        runtime.close()
