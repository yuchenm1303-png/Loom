from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence

from app.ai import AIMessage, MessageRole, ToolCall

from .contracts import AgentEvent, AgentEventKind, ToolEffect


def tool_call_fingerprint(call: ToolCall) -> str:
    payload = json.dumps(
        {"tool": call.name, "arguments": call.arguments},
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _reads_only(event: AgentEvent) -> bool:
    """Left the world as it was, whatever permission it needed (a web search needs one and changes nothing)."""
    return str(event.data.get("effect") or "") == ToolEffect.READ_ONLY.value or bool(event.data.get("reads_only"))


def recent_read_only_repeat_count(
    events: Sequence[AgentEvent],
    *,
    turn_id: str,
    fingerprint: str,
) -> int:
    count = 0
    for event in reversed(events):
        if event.turn_id != turn_id:
            continue
        if event.kind is not AgentEventKind.TOOL_STARTED:
            continue
        if not _reads_only(event):
            break
        if str(event.data.get("call_fingerprint") or "") == fingerprint:
            count += 1
    return count


#: Kinds after which the same question can have a new answer, or an old answer is no longer in front of the model.
REPEAT_BOUNDARIES = (AgentEventKind.USER_MESSAGE, AgentEventKind.CONTEXT_CHECKPOINTED)
#: Calls that are not lookups themselves and still leave one's answer as it was: the plan, and reading files.
_ANSWERS_UNCHANGED = frozenset({"update_plan", "manage_plan", "list_workspace_files", "read_workspace_text",
                                "search_workspace_text"})
REPEATS_BEFORE_REFUSAL = 2
_REPEAT_WINDOW = 16


def earlier_identical_lookups(
    events: Sequence[AgentEvent],
    *,
    turn_id: str,
    fingerprint: str,
) -> tuple[str, ...]:
    """The call ids, newest first, of the same lookup already answered in this turn with nothing done since.

    Looking things up, reading files and planning leave the answer as it was. Anything else (an edit, a command,
    a wait, a click), a message from the person or a context checkpoint starts the count again.
    """

    found: list[str] = []
    seen = 0
    for event in reversed(events):
        if event.turn_id != turn_id:
            continue
        if event.kind in REPEAT_BOUNDARIES:
            break
        if event.kind is not AgentEventKind.TOOL_STARTED:
            continue
        if not (event.data.get("stable_answer") or event.data.get("tool") in _ANSWERS_UNCHANGED):
            break
        if str(event.data.get("call_fingerprint") or "") == fingerprint:
            found.append(str(event.data.get("call_id") or ""))
        seen += 1
        if seen >= _REPEAT_WINDOW:
            break
    return tuple(found)


def recent_tool_repeat_count(
    events: Sequence[AgentEvent],
    *,
    turn_id: str,
    fingerprint: str,
    max_prior_calls: int = 40,
) -> int:
    """Count exact earlier calls without claiming their result is reusable.

    ``exec`` is intentionally classified as sensitive because an arbitrary
    command may mutate external state.  That classification used to make all
    command repetition invisible to convergence guidance, including identical
    SSH status probes.  This bounded count is advisory only: it never skips a
    call or treats an old result as current.
    """

    count = 0
    inspected = 0
    for event in reversed(events):
        if event.turn_id != turn_id or event.kind is not AgentEventKind.TOOL_STARTED:
            continue
        inspected += 1
        if str(event.data.get("call_fingerprint") or "") == fingerprint:
            count += 1
        if inspected >= max(1, int(max_prior_calls)):
            break
    return count


def model_execution_guidance(
    events: Sequence[AgentEvent],
    *,
    turn_id: str,
) -> tuple[AIMessage | None, dict[str, object]]:
    turn_events = [event for event in events if event.turn_id == turn_id]
    last_request_index = max(
        (
            index
            for index, event in enumerate(turn_events)
            if event.kind is AgentEventKind.MODEL_REQUESTED
        ),
        default=-1,
    )
    repeats = [
        event
        for event in turn_events[last_request_index + 1 :]
        if event.kind is AgentEventKind.TOOL_STARTED
        and int(event.data.get("repeat_count") or 0) > 0
    ]
    sensitive_repeats = [
        event
        for event in repeats
        if str(event.data.get("effect") or "") == ToolEffect.SENSITIVE.value and not _reads_only(event)
    ]
    read_only_repeats = [event for event in repeats if _reads_only(event)]

    # Tool volume is not evidence that a task needs another audit/replan.
    # Only report an observed repetition, once, without interrupting execution.
    if not repeats:
        return None, {}

    parts = ["LOOM_EXECUTION_GUIDANCE v1"]
    metadata: dict[str, object] = {}
    if read_only_repeats:
        tools = sorted({str(event.data.get("tool") or "tool") for event in read_only_repeats})
        # The call named here makes each new repeat a new message. Contextual items are not said twice in the
        # same words, so one warning from an earlier turn was all a model saw while it searched eleven times.
        latest = str(read_only_repeats[-1].data.get("call_id") or "")
        parts.append(
            "A read-only operation was repeated with identical normalized arguments and no intervening "
            "recorded mutation. Treat the newest result as confirmation, avoid repeating it again unless "
            "state may have changed, and use read_durable_tool_result for exact prior evidence. "
            f"Repeated tools: {', '.join(tools)} (latest call: {latest})."
        )
        metadata["duplicate_read_only_calls"] = len(read_only_repeats)
    if sensitive_repeats:
        tools = sorted({str(event.data.get("tool") or "tool") for event in sensitive_repeats})
        parts.append(
            "A sensitive operation was requested again with exactly the same normalized arguments. "
            "Do not assume its old result is current or reuse it automatically, but before running it "
            "again decide whether external state could actually have changed. If this is only recovery "
            "after compaction, inspect the durable result first and avoid another full audit. "
            f"Repeated sensitive tools: {', '.join(tools)}."
        )
        metadata["duplicate_sensitive_calls"] = len(sensitive_repeats)
    return AIMessage(
        role=MessageRole.SYSTEM,
        name="loom_execution_guidance",
        content="\n".join(parts),
    ), metadata


__all__ = [
    "REPEATS_BEFORE_REFUSAL",
    "REPEAT_BOUNDARIES",
    "earlier_identical_lookups",
    "model_execution_guidance",
    "recent_read_only_repeat_count",
    "recent_tool_repeat_count",
    "tool_call_fingerprint",
]
