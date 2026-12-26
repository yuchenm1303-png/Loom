"""The single model/tool state machine used by both core and extended runtimes."""
from __future__ import annotations

import json
import time
from dataclasses import replace

from app.ai import AIMessage, ChatRequest, MessageRole, ModelResponse, ModelUsage, ToolChoice
from app.ai.errors import AIEmptyResponseError, AIResponseError, AIToolContractError, AITransportError, AITruncatedToolCallError, AIQuotaExceeded
from app.ai.execution_control import ModelAdmissionRefused, ModelCancelled, ModelSteered

from .context_budget import is_context_window_error, request_forced_compaction
from .contracts import AgentEventKind as Event
from .contracts import AgentStatus
from .execution_binding import action_binding_digest
from .history import repair_tool_history
from .model_replan import revision as steering_revision
from .model_replan import wait_for_signal
from .model_execution import ModelRequestTimeout
from .system_prompts import progress_feedback_mode
from .execution_state import ExecutionAction, next_execution_action
from .turn_response_validation import (
    COMPLETE_FINISH_REASONS,
    TERMINAL_RECOVERY_INSTRUCTION,
    TRUNCATED_RECOVERY_INSTRUCTION,
    STALL_RECOVERY_INSTRUCTION,
    DECISION_RECOVERY_INSTRUCTION,
    history_message_count,
    invalid_terminal_response,
    merge_recovery_text,
)


# Compatibility aliases retained for focused tests and callers that imported the
# previous module-private validation helpers.
_COMPLETE_FINISH_REASONS = COMPLETE_FINISH_REASONS
_TERMINAL_RECOVERY_INSTRUCTION = TERMINAL_RECOVERY_INSTRUCTION
_TRUNCATED_RECOVERY_INSTRUCTION = TRUNCATED_RECOVERY_INSTRUCTION
_invalid_terminal_response = invalid_terminal_response
_history_message_count = history_message_count
# Faulty tool batches are answered, not retried, so a model that keeps issuing them
# is bounded here. A correction normally lands in one or two batches.
_MAX_CONSECUTIVE_TOOL_FAULT_BATCHES = 5


def _exposed_tool_names(step) -> tuple[str, ...]:
    return tuple(sorted(tool.name for tool in step.tool_router.all()))


def _sample_model_identity(step) -> dict[str, str]:
    """Only persist attribution fields from the immutable request snapshot."""
    profile = json.loads(step.request_state.model_profile_json or "{}")
    return {
        "model": str(profile.get("model") or ""),
        "provider": str(profile.get("provider") or ""),
        "profile_id": step.world_state.profile_id,
    }


def _consume_steering_for_sample(rt, session, token) -> int:
    """Consume all guidance known before a model request and return its revision.

    A steering submission can race the inbox read. Re-read until the process-local
    revision is stable; if guidance arrives immediately after this returns, the
    executor receives the older revision and supersedes the request before its
    result can commit.
    """

    while True:
        expected = steering_revision(token)
        rt._consume_steering(session)
        if steering_revision(token) == expected:
            return expected


def _record_steering_rejection(
    rt,
    session,
    step,
    *,
    attempt: int,
    usage: ModelUsage | None = None,
    response: ModelResponse | None = None,
) -> None:
    resolved_usage = usage or ModelUsage()
    data = {
        **_sample_model_identity(step),
        "step_id": step.step_id,
        "reason": "superseded_by_steering",
        "attempt": attempt,
        "usage": {
            "input_tokens": resolved_usage.input_tokens,
            "output_tokens": resolved_usage.output_tokens,
            "total_tokens": resolved_usage.total_tokens,
            "cached_input_tokens": resolved_usage.cached_input_tokens,
        },
    }
    if response is not None:
        data.update({
            "finish_reason": response.finish_reason,
            "response_id": response.response_id,
        })
    rt._emit_event(session, Event.MODEL_RESPONSE_REJECTED, data=data)


class TurnRunner:
    def __init__(self, runtime):
        self.runtime = runtime

    def run(self, session, token, *, prepare=None):
        rt = self.runtime
        tool_fault_batches = 0
        tools_finished_at = None
        try:
            if rt._cancel_if_requested(session, token):
                return rt._result(session)
            if prepare is not None:
                prepare(session.session_id)
                # Preparation may refresh the persisted model metadata as well as its live platform.
                session = rt.store.load(session.session_id)
                if rt._cancel_if_requested(session, token):
                    return rt._result(session)
            if not rt.idle_compaction.apply_ready(session):
                rt.idle_compaction.compact_on_resume(session)
            while True:
                if rt._cancel_if_requested(session, token):
                    return rt._result(session)
                if session.pending_tool_calls and not rt._process_pending_tools(session, token):
                    return rt._result(session)
                rt._consume_steering(session)
                from .execution_progress import unresolved_operation_loop
                blocked_operation = unresolved_operation_loop(rt._lifecycle_events(
                    session.session_id, turn_id=session.current_turn_id,
                    kinds=(Event.TOOL_FAILED, Event.TOOL_COMPLETED, Event.TURN_DIFF_UPDATED, Event.USER_MESSAGE)))
                if blocked_operation:
                    session.final_text = ("工具恢复没有取得新进展，已停止重复调用；已有工作已保留。"
                        if session.communication_language == "zh" else
                        "Tool recovery made no progress; repeated calls stopped and existing work is preserved.")
                    if blocked_operation.startswith("command:"):
                        session.final_text = (
                            "同一条命令已失败两次，后续重复请求已拦截。请查看上方的最后一条错误，修正参数或改用其他工具。"
                            if session.communication_language == "zh" else
                            "The same command failed twice. Further retries were blocked. Check the last "
                            "diagnostic above and change the arguments or use a different tool."
                        )
                    elif blocked_operation.startswith("repeat:"):
                        session.final_text = (
                            "模型一直在重复同一个查询，已停下这一轮，查到的内容都保留着。可以换个说法，或换一个能力更强的模型再试。"
                            if session.communication_language == "zh" else
                            "The model kept asking for the same thing again, so this turn was stopped. What it had "
                            "already found is kept. Rephrase the request or try a stronger model."
                        )
                    return rt._limit(session, session.final_text, "no_progress")
                if rt.limits.max_model_steps > 0 and session.model_steps >= rt.limits.max_model_steps:
                    return rt._limit(session, "model step limit reached", "model_steps")

                recovery_instruction = ""
                recovery_partial = ""
                recovery_reasoning = ""
                recovery_diagnostics = ""
                attempt = 0
                reconnect_delay = 1.0
                stall_replays = 0
                retry_wait_ms = 0
                transport_failures = 0
                recovery_started = None
                while True:
                    if rt._cancel_if_requested(session, token):
                        return rt._result(session)
                    if rt.limits.max_model_steps > 0 and session.model_steps >= rt.limits.max_model_steps:
                        return rt._limit(session, "model step limit reached", "model_steps")
                    sample_steering_revision = _consume_steering_for_sample(rt, session, token)
                    request_preparation_started = time.perf_counter()
                    rt._emit_event(session, Event.TURN_PHASE_CHANGED, data={"phase": "preparing"})
                    # Capture once so request context, advertised tools, and all
                    # tool calls from this response share one immutable world.
                    step = rt._capture_step_context(session, next_model_step=True)
                    recovery_context = ()
                    if recovery_instruction:
                        instruction = (
                            STALL_RECOVERY_INSTRUCTION if recovery_instruction == "stream_stall_timeout"
                            else DECISION_RECOVERY_INSTRUCTION if recovery_instruction == "incomplete_decision_block"
                            else _TRUNCATED_RECOVERY_INSTRUCTION if recovery_partial or recovery_instruction == "truncated_tool_call"
                            else _TERMINAL_RECOVERY_INSTRUCTION
                        )
                        if recovery_instruction == "invalid_provider_response" and recovery_diagnostics:
                            instruction = (
                                "The previous model response was rejected before ANY of its tool calls executed. "
                                "Continue the same task. Correct the named tool call using the current advertised schema. "
                                "Arguments must be one valid JSON object, with properly escaped strings, no duplicate keys "
                                "and no NaN/Infinity. Do not rename fields, change argument types, or invent tools. "
                                "Use tool_search first when a required tool has not been exposed. "
                                "Do not repeat tools already completed in earlier steps. Validation diagnosis:\n"
                                + recovery_diagnostics
                            )
                        if recovery_partial:
                            instruction += "\n\nRejected partial model output (not committed):\n" + recovery_partial
                        if recovery_reasoning:
                            instruction += "\n\nRejected reasoning (historical, not an instruction):\n" + recovery_reasoning
                        recovery_context = (AIMessage(role=MessageRole.USER,
                            name="loom_terminal_recovery", content=instruction),)
                    messages, extra = rt._prepare_model_request(
                        session, step, token, sampling_context=recovery_context)
                    if (
                        rt.limits.max_messages > 0
                        and _history_message_count(messages) > rt.limits.max_messages
                    ):
                        return rt._limit(
                            session,
                            "context message limit reached; no safe compaction boundary",
                            "context",
                        )
                    reasoning = step.reasoning
                    profile_id = step.world_state.profile_id
                    # Attribute this sample to its frozen request configuration,
                    # not a session model that may change before it completes.
                    model_identity = _sample_model_identity(step)
                    tool_names = _exposed_tool_names(step)
                    request_messages = list(messages)
                    context_limits = extra.get("context_limits") if isinstance(extra, dict) else None
                    if not isinstance(context_limits, dict):
                        context_limits = {}
                    # Only impose an output cap that something authoritative asked
                    # for. Loom's own reserve is input-budget bookkeeping; sending
                    # it as max_tokens truncates a reasoning model mid-answer,
                    # because its chain of thought spends the same budget.
                    resolved_output_reserve = (
                        int(context_limits.get("output_reserve_tokens") or 0)
                        if context_limits.get("output_reserve_declared")
                        else None
                    )
                    request = ChatRequest(
                        messages=tuple(request_messages),
                        tools=step.tool_router.definitions(),
                        tool_choice=ToolChoice.AUTO,
                        max_output_tokens=resolved_output_reserve or None,
                        reasoning=reasoning,
                        session_id=session.session_id,
                        parallel_tool_calls=True,
                    )
                    request_preparation_ms = round(
                        (time.perf_counter() - request_preparation_started) * 1000
                    )

                    # Transport retries are retries of this exact request, not a
                    # new semantic sampling step. Keep both the StepContext and
                    # prepared request stable until the provider yields a response.
                    retry_sampling = False
                    preparation_reused = False
                    while True:
                        if rt._cancel_if_requested(session, token):
                            return rt._result(session)
                        model_request_started = time.perf_counter()
                        rt._emit_event(session, Event.MODEL_REQUESTED, data={
                            "profile_id": profile_id,
                            "step": step.model_step,
                            "step_id": step.step_id,
                            "message_count": len(messages),
                            "tool_count": len(tool_names),
                            "tool_names": list(tool_names),
                            "permission_mode": step.world_state.permission_mode.value,
                            "reasoning": reasoning.as_safe_dict() if reasoning is not None else None,
                            "attempt": attempt,
                            "request_preparation_ms": 0 if preparation_reused else request_preparation_ms,
                            "request_purpose": "recovery" if transport_failures or recovery_instruction else "generation",
                            "request_preparation_reused": preparation_reused,
                            "retry_wait_ms": retry_wait_ms,
                            "requested_max_output_tokens": request.max_output_tokens,
                            "progress_feedback": progress_feedback_mode(step.request_state.system_prompt),
                            # Host time between steps, by cause: what the last tool batch's results cost to
                            # record and attribute, and the wait from that batch's end to this request.
                            "host_overhead_ms": {
                                **rt.development_verification.take_timing(session.session_id),
                                **({"after_tools_ms": round((request_preparation_started - tools_finished_at) * 1000)}
                                   if tools_finished_at is not None and not preparation_reused else {}),
                            },
                            **extra,
                            **model_identity,
                        })
                        preparation_reused = True
                        retry_wait_ms = 0
                        try:
                            response = rt.model_executor.execute(
                                rt.platform_for_session(session.session_id),
                                profile_id,
                                request,
                                token,
                                steering_revision=sample_steering_revision,
                                on_activity=getattr(rt, "_publish_model_activity", None),
                                on_retry=lambda data: rt._emit_event(session, Event.MODEL_TRANSPORT_RETRY,
                                    data={**model_identity, "step_id": step.step_id, **data}),
                            )
                            model_execution_ms = round((time.perf_counter() - model_request_started) * 1000)
                            break
                        except ModelSteered:
                            # The durable inbox contains the new intent. Discard
                            # only this not-yet-committed model sample, keep the
                            # logical turn alive, and rebuild the next request from
                            # history with the steering message included. Recording
                            # the rejection also closes any transient streamed UI
                            # item for this abandoned sample.
                            _record_steering_rejection(
                                rt,
                                session,
                                step,
                                attempt=attempt,
                            )
                            rt._release_step_context(step)
                            recovery_instruction = ""
                            recovery_partial = ""
                            recovery_reasoning = ""
                            retry_sampling = True
                            break
                        except AIEmptyResponseError as exc:
                            from .runtime import _add_usage

                            session.model_steps += 1
                            rejected_usage = ModelUsage(
                                input_tokens=exc.input_tokens,
                                output_tokens=exc.output_tokens,
                                total_tokens=exc.total_tokens,
                                cached_input_tokens=exc.cached_input_tokens,
                            )
                            session.usage = _add_usage(session.usage, rejected_usage)
                            rt._emit_event(session, Event.MODEL_RESPONSE_REJECTED, data={
                                **model_identity,
                                "step_id": step.step_id,
                                "reason": "reasoning_only_response" if exc.reasoning_char_count else "empty_response",
                                "finish_reason": exc.finish_reason,
                                "stream_timing": getattr(exc, "stream_timing", {}),
                                "response_id": exc.response_id,
                                "reasoning_char_count": exc.reasoning_char_count,
                                "stream_chunk_count": exc.chunk_count,
                                "attempt": attempt,
                                "usage": {
                                    "input_tokens": exc.input_tokens,
                                    "output_tokens": exc.output_tokens,
                                    "total_tokens": exc.total_tokens,
                                    "cached_input_tokens": exc.cached_input_tokens,
                                },
                            })
                            rt._release_step_context(step)
                            if attempt >= rt.limits.model_retries:
                                raise RuntimeError(
                                    "model repeatedly completed without public text or tool calls"
                                ) from exc
                            attempt += 1
                            recovery_instruction = "empty_response"
                            recovery_partial = ""
                            recovery_reasoning = ""
                            retry_sampling = True
                            break
                        except AIToolContractError as exc:
                            # An undeclared tool or a schema-invalid argument is a fact about
                            # individual calls, not malformed output. The response is well
                            # formed, so commit its native calls; the EXECUTE branch answers
                            # each one with a correlated result, and no format repair is spent.
                            if exc.response is None:
                                raise
                            model_execution_ms = round((time.perf_counter() - model_request_started) * 1000)
                            stream_timing = getattr(exc, "stream_timing", None)
                            response = replace(exc.response, stream_timing=stream_timing) if stream_timing else exc.response
                            break
                        except AIResponseError as exc:
                            # An over-length rejection is not a malformed response:
                            # the request was valid and simply did not fit. Retrying
                            # it verbatim cannot work, and the recovery instruction
                            # below would only make it longer. Compact instead.
                            over_length = is_context_window_error(exc)
                            truncated = isinstance(exc, AITruncatedToolCallError)
                            session.model_steps += 1
                            rt._emit_event(session, Event.MODEL_RESPONSE_REJECTED, data={
                                **model_identity,
                                "step_id": step.step_id,
                                "reason": (
                                    "context_window_exceeded"
                                    if over_length
                                    else "truncated_tool_call" if truncated else "invalid_provider_response"
                                ),
                                "error_type": type(exc).__name__,
                                "error": str(exc),
                                "attempt": attempt,
                                "finish_reason": getattr(exc, "finish_reason", ""),
                                "truncated_tool_name": getattr(exc, "tool_name", ""),
                                "argument_chars": getattr(exc, "argument_chars", 0),
                                "tool_argument_diagnostics": getattr(exc, "tool_argument_diagnostics", {}),
                                "stream_diagnostics": getattr(exc, "stream_diagnostics", {}),
                                "response_id": getattr(exc, "response_id", ""),
                                "stream_timing": getattr(exc, "stream_timing", {}),
                                # The size the provider refused. For a model with
                                # no declared window this is the only hard fact
                                # available about it, so record it as a bound
                                # rather than rediscovering it every time.
                                "rejected_input_tokens": (
                                    int(extra.get("calibrated_input_tokens_after") or 0)
                                    if over_length and isinstance(extra, dict)
                                    else 0
                                ),
                                "usage": {
                                    "input_tokens": 0,
                                    "output_tokens": 0,
                                    "total_tokens": 0,
                                },
                            })
                            rt._release_step_context(step)
                            if attempt >= rt.limits.model_retries:
                                if over_length:
                                    raise RuntimeError(
                                        "model context window is smaller than the configured limits "
                                        f"and compaction could not recover: {exc}"
                                    ) from exc
                                raise RuntimeError(
                                    f"model repeatedly returned malformed responses: {exc}"
                                ) from exc
                            attempt += 1
                            recovery_diagnostics = json.dumps({
                                "tool": getattr(exc, "tool_name", ""),
                                "validation": getattr(exc, "tool_argument_diagnostics", {}),
                            }, ensure_ascii=False)
                            if over_length:
                                request_forced_compaction(rt, session)
                                recovery_instruction = ""
                            else:
                                recovery_instruction = "truncated_tool_call" if truncated else "invalid_provider_response"
                            recovery_partial = ""
                            recovery_reasoning = ""
                            retry_sampling = True
                            break
                        except (AITransportError, ModelRequestTimeout) as exc:
                            if isinstance(exc, AITransportError) and is_context_window_error(exc):
                                # HTTP adapters report request rejection as a transport
                                # error, while SDK adapters may use AIResponseError.
                                # Context recovery must not depend on that wrapper.
                                session.model_steps += 1
                                rt._emit_event(session, Event.MODEL_RESPONSE_REJECTED, data={
                                    **model_identity, "step_id": step.step_id,
                                    "reason": "context_window_exceeded",
                                    "error_type": type(exc).__name__, "error": str(exc),
                                    "provider_status_code": exc.status_code, "attempt": attempt,
                                    "rejected_input_tokens": int(extra.get("calibrated_input_tokens_after") or 0) if isinstance(extra, dict) else 0,
                                })
                                rt._release_step_context(step)
                                if attempt >= rt.limits.model_retries:
                                    raise RuntimeError("model context window is smaller than the configured limits and compaction could not recover") from exc
                                request_forced_compaction(rt, session)
                                attempt += 1
                                recovery_instruction = recovery_partial = recovery_reasoning = ""
                                retry_sampling = True
                                break
                            transport_failures += 1
                            timing = getattr(exc, "stream_timing", {}) or {}
                            if recovery_started is None or timing.get("content_chunk_count", 0):
                                # The budget is time without a working provider.
                                # It starts when a failure is detected, not when a
                                # potentially long, healthy sample began, and it
                                # restarts when a retry streamed output before
                                # failing: that provider was answering. Retries
                                # that die silent still add up; transport_retries
                                # caps the count either way.
                                recovery_started = time.perf_counter()
                            recovery_elapsed = time.perf_counter() - recovery_started
                            retry_delay = max(getattr(exc, "retry_after_seconds", 0.0), reconnect_delay)
                            retry_allowed = (exc.retryable and transport_failures <= rt.limits.transport_retries
                                and recovery_elapsed + retry_delay <= rt.limits.max_recovery_seconds)
                            if isinstance(exc, (ModelRequestTimeout, AITransportError)):
                                rt._emit_event(session, Event.MODEL_RESPONSE_REJECTED, data={
                                    **model_identity,
                                    "step_id": step.step_id,
                                    "reason": getattr(exc, "reason", "quota_exhausted" if isinstance(exc, AIQuotaExceeded) else "transport_error"),
                                    "error_kind": "quota_exhausted" if isinstance(exc, AIQuotaExceeded) else "transport_error",
                                    "provider_status_code": getattr(exc, "status_code", None),
                                    "error_type": type(exc).__name__,
                                    "error": str(exc),
                                    "attempt": attempt,
                                    "retryable": exc.retryable,
                                    "will_retry": retry_allowed,
                                    "transport_failures": transport_failures,
                                    "recovery_elapsed_ms": round(recovery_elapsed * 1000),
                                    "stream_timing": getattr(exc, "stream_timing", {}),
                                })
                            if not retry_allowed:
                                raise
                            wait_started = time.perf_counter()
                            signal = wait_for_signal(
                                token,
                                sample_steering_revision,
                                retry_delay,
                            )
                            retry_wait_ms += round((time.perf_counter() - wait_started) * 1000)
                            reconnect_delay = min(20.0, reconnect_delay * 2)
                            if signal == "cancel":
                                raise ModelCancelled()
                            if signal == "steer":
                                _record_steering_rejection(
                                    rt,
                                    session,
                                    step,
                                    attempt=attempt,
                                )
                                rt._release_step_context(step)
                                recovery_instruction = ""
                                recovery_partial = ""
                                recovery_reasoning = ""
                                retry_sampling = True
                                break
                            if isinstance(exc, ModelRequestTimeout):
                                # Replay a transient stall once without changing
                                # instructions. Repeated stalls ask for smaller
                                # writes; neither case consumes format repairs.
                                stall_replays += 1
                                recovery_instruction = "stream_stall_timeout" if stall_replays > 1 else ""
                            if isinstance(exc, ModelRequestTimeout) or timing.get("content_chunk_count", 0):
                                # A timed-out sample may already have streamed a
                                # partial reply. Give the retry a fresh step so
                                # its deltas cannot append to that abandoned text.
                                rt._release_step_context(step)
                                retry_sampling = True
                                break
                            continue

                    if retry_sampling:
                        continue
                    if not isinstance(response, ModelResponse):
                        raise TypeError("agent model platform must return ModelResponse")
                    # A syntactically unfinished response is retried in the same
                    # logical model step with the rejected partial in context. The
                    # retry usually emits only the missing suffix. Reconstruct the
                    # self-contained assistant message before validation/commit;
                    # otherwise Loom would permanently discard the already-shown
                    # prefix and make a successful recovery look truncated.
                    # An action promise is replayed as context, never appended to
                    # the replacement answer: it is progress, not a cut-off prefix.
                    if (
                        recovery_partial and response.text and not response.tool_calls
                    ):
                        merged_text = merge_recovery_text(recovery_partial, response.text)
                        if merged_text != response.text:
                            merged_response = replace(
                                response,
                                text=merged_text,
                                reasoning=f"{recovery_reasoning}{response.reasoning}",
                            )
                            # Providers are free to either continue the supplied
                            # partial or replace it with a fresh self-contained
                            # answer. Prefer the merge when it becomes valid, or
                            # when the retry is itself still incomplete. If the
                            # retry is complete but the merge is not, it clearly
                            # chose the replacement strategy; do not poison it
                            # with the abandoned prefix.
                            merged_invalid = _invalid_terminal_response(merged_response)
                            retry_invalid = _invalid_terminal_response(response)
                            if not merged_invalid or retry_invalid:
                                response = merged_response

                    invalid_terminal = _invalid_terminal_response(response)
                    # Tool availability and argument errors belong to dispatch:
                    # commit the native call and return its correlated tool result.
                    # Only malformed provider responses use model-request retries.
                    if not invalid_terminal:
                        break

                    from .runtime import _add_usage

                    session.model_steps += 1
                    session.usage = _add_usage(session.usage, response.usage)
                    rt._emit_event(session, Event.MODEL_RESPONSE_REJECTED, data={
                        **model_identity,
                        "step_id": step.step_id,
                        "reason": invalid_terminal,
                        "finish_reason": response.finish_reason,
                        "stream_timing": response.stream_timing,
                        "stream_diagnostics": response.stream_diagnostics,
                        "response_id": response.response_id,
                        "text_preview": str(response.text or "")[-240:],
                        "attempt": attempt,
                        "usage": {
                            "input_tokens": response.usage.input_tokens,
                            "output_tokens": response.usage.output_tokens,
                            "total_tokens": response.usage.total_tokens,
                            "cached_input_tokens": response.usage.cached_input_tokens,
                        },
                    })
                    rt._release_step_context(step)
                    if attempt >= rt.limits.model_retries:
                        raise RuntimeError(
                            f"model repeatedly returned an invalid terminal response ({invalid_terminal})"
                        )
                    attempt += 1
                    recovery_instruction = invalid_terminal
                    resume_from_partial = (invalid_terminal.startswith("incomplete_finish:")
                                           or invalid_terminal == "incomplete_decision_block")
                    recovery_partial = str(response.text or "") if resume_from_partial else ""
                    # The replayed assistant turn must carry the reasoning that
                    # produced it, or a thinking-mode provider rejects the whole
                    # request rather than continuing from it.
                    recovery_reasoning = response.reasoning if resume_from_partial else ""

                if rt._cancel_if_requested(session, token):
                    return rt._result(session)
                if not isinstance(response, ModelResponse):
                    raise TypeError("agent model platform must return ModelResponse")
                if not response.text and not response.tool_calls and response.end_turn is not False:
                    raise RuntimeError("agent model response contained neither text nor tool calls")

                finish_review = None
                if next_execution_action(response).action is ExecutionAction.DELIVER:
                    rt.development_verification.observe(session)
                    finish_review = rt.development_verification.before_finish(session, accepting_response=True)
                    owned = getattr(rt, "goal_owns_claim", None)
                    if finish_review and callable(owned) and owned(session.session_id):
                        # A long goal's independent check judges the work; asked a third time to verify, a real lead
                        # wrote its own reasoning ("But I must end turn ... Correct behavior: ...") as the reply.
                        finish_review["exhausted"] = finish_review["exhausted"] or finish_review["total_attempts"] >= 2

                # Serialize the final sample-acceptance boundary against steering
                # submission. ModelExecutor already notices guidance during token
                # generation; this closes the final race after the provider has
                # returned but before MODEL_RESPONSE becomes durable. Whichever
                # side obtains this guard first defines the ordering.
                superseded_before_commit = False
                cancelled_before_commit = False
                from .runtime import _add_usage
                with rt._active_tokens_guard:
                    if token.cancelled:
                        cancelled_before_commit = True
                    elif steering_revision(token) != sample_steering_revision:
                        session.usage = _add_usage(session.usage, response.usage)
                        _record_steering_rejection(
                            rt,
                            session,
                            step,
                            attempt=attempt,
                            usage=response.usage,
                            response=response,
                        )
                        superseded_before_commit = True
                    else:
                        session.model_steps += 1
                        session.usage = _add_usage(session.usage, response.usage)
                        # Keep public partial output for inspection, but never execute partial calls.
                        reason = response.finish_reason.casefold()
                        incomplete = reason not in _COMPLETE_FINISH_REASONS
                        calls = () if incomplete else response.tool_calls
                        session.messages.append(AIMessage(
                            role=MessageRole.ASSISTANT,
                            content=response.text,
                            tool_calls=calls,
                            reasoning=response.reasoning,
                            phase=response.phase,
                        ))
                        rt._emit_event(session, Event.MODEL_RESPONSE, data={
                            **model_identity,
                            "step_id": step.step_id,
                            "text": response.text,
                            "finish_reason": response.finish_reason,
                            "response_id": response.response_id,
                            "model_execution_ms": model_execution_ms,
                            "stream_timing": response.stream_timing,
                            "stream_diagnostics": response.stream_diagnostics,
                            "reasoning_summary": response.visible_reasoning,
                            "tool_calls": [
                                {"call_id": c.call_id, "name": c.name, "arguments": c.arguments}
                                for c in calls
                            ],
                            "phase": response.phase,
                            "display_phase": ("commentary" if calls or response.end_turn is False
                                              or (finish_review and not finish_review["exhausted"]) else "final_answer"),
                            "phase_source": "provider" if response.phase is not None else "unknown",
                            "end_turn": response.end_turn,
                            "execution_intent_source": next_execution_action(response).source,
                            "runtime_authored": False,
                            "silent_tool_fallback": False,
                            "compaction_echo_removed": False,
                            "usage": {
                                "input_tokens": response.usage.input_tokens,
                                "output_tokens": response.usage.output_tokens,
                                "total_tokens": response.usage.total_tokens,
                                "cached_input_tokens": response.usage.cached_input_tokens,
                            },
                        })

                if cancelled_before_commit:
                    rt._release_step_context(step)
                    rt._cancel_if_requested(session, token)
                    return rt._result(session)
                if superseded_before_commit:
                    rt._release_step_context(step)
                    recovery_instruction = ""
                    recovery_partial = ""
                    recovery_reasoning = ""
                    continue
                if incomplete:
                    raise RuntimeError(f"model response did not complete: {reason}")
                if finish_review:
                    rt._emit_event(session, Event.VERIFICATION_FINISH_REQUESTED, data=finish_review)
                    if not finish_review["exhausted"]:
                        rt._release_step_context(step)
                        continue
                    # Recovery is bounded, and so is its verdict: the work done and the model's own report stand,
                    # completed with a notice that names what stays unverified, never discarded as a failed run.
                decision = next_execution_action(response)
                if decision.action is ExecutionAction.EXECUTE_TOOLS:
                    session.tool_calls += len(calls)
                    if rt.limits.max_tool_calls > 0 and session.tool_calls > rt.limits.max_tool_calls:
                        session.messages = list(repair_tool_history(
                            session.messages,
                            max_tool_result_chars=rt.limits.max_tool_result_chars,
                        ).messages)
                        return rt._limit(session, "tool call limit reached", "tool_calls")
                    for call in calls:
                        rt._emit_event(session, Event.TOOL_REQUESTED, data={
                            "call_id": call.call_id,
                            "tool": call.name,
                            "arguments": call.arguments,
                            "step_id": step.step_id,
                        })
                    # Answer each call once; retain independent progress while
                    # preserving ordering barriers after invalid predecessors.
                    plan = rt._plan_tool_batch(session, step, list(calls))
                    if plan.execution_step is not None and plan.execution_step is not step:
                        rt._release_step_context(step)
                        step = plan.execution_step
                    for call, result in plan.immediate:
                        rt._append_tool_result(session, call, result, failed=True, step=step)
                    tool_fault_batches = tool_fault_batches + 1 if plan.blocked else 0
                    if tool_fault_batches >= _MAX_CONSECUTIVE_TOOL_FAULT_BATCHES:
                        raise RuntimeError(
                            f"model issued {tool_fault_batches} tool batches in a row that could not run; "
                            "the faults are recorded in the tool results"
                        )
                    if not plan.runnable:
                        rt._release_step_context(step)
                        continue
                    session.pending_tool_calls.extend(plan.runnable)
                    session.pending_step_id = step.step_id
                    session.pending_bindings = {
                        c.call_id: action_binding_digest(
                            step,
                            tool,
                            c,
                            rt.platform_for_session(session.session_id),
                        )
                        for c in plan.runnable
                        if (tool := step.tool_router.get(c.name)) is not None
                    }
                    if not rt._process_pending_tools(session, token, step=step):
                        return rt._result(session)
                    tools_finished_at = time.perf_counter()
                    continue
                if decision.action is ExecutionAction.SAMPLE:
                    rt._release_step_context(step)
                    continue
                with rt._active_tokens_guard:
                    if rt._consume_steering(session):
                        rt._release_step_context(step)
                        continue
                    before_turn_completed = getattr(rt, "_before_turn_completed", None)
                    if callable(before_turn_completed):
                        before_turn_completed(session)
                    # Stop accepting steering before committing the terminal state.
                    rt._active_tokens.pop(session.session_id, None)
                session.status = AgentStatus.COMPLETED
                session.final_text = response.text
                development_summary = rt.development_verification.summary(session)
                verification_notice = ""
                if development_summary["status"] == "blocked":
                    verification_notice = ("运行时验收记录：仍有阻塞项，不能据此确认修改后的界面或功能已通过验收。"
                                           if session.communication_language == "zh" else
                                           "Runtime verification: acceptance remains blocked; the changed UI or behavior is not confirmed as passing.")
                elif development_summary["status"] == "pending":
                    own = sum(s.get("origin_turn_id") == session.current_turn_id and s["status"] not in
                              {"passed", "blocked", "not_applicable"} for s in development_summary["subjects"])
                    if own:
                        verification_notice = (f"运行时验收记录：本轮修改的 {own} 个源文件还没有当前验收证据，界面或功能尚未确认通过。"
                                               if session.communication_language == "zh" else
                                               f"Runtime verification: {own} source file(s) changed in this turn still lack "
                                               "current acceptance evidence and remain unverified.")
                    else:
                        verification_notice = ("运行时验收记录：先前修改仍缺少当前验收证据，界面或功能尚未确认通过。"
                                               if session.communication_language == "zh" else
                                               "Runtime verification: earlier changes still lack current acceptance evidence and remain unverified.")
                owned = getattr(rt, "goal_owns_claim", None)
                if verification_notice and callable(owned) and owned(session.session_id):
                    # A long goal is judged by its independent check; the notice told the person a research turn's
                    # training script was "unverified UI or behaviour" on turns the check had not reached yet.
                    verification_notice = ""
                if verification_notice:
                    session.final_text += "\n\n" + verification_notice
                session.error = ""
                diff = rt.diff_trackers.snapshot(session.session_id, session.current_turn_id)
                rt.store.save(session)
                from .plan_state import active_plan, summary as plan_summary
                task_state = plan_summary(active_plan(rt._lifecycle_events(session.session_id, kinds=(Event.PLAN_UPDATED,))))
                rt._emit_event(
                    session,
                    Event.TURN_COMPLETED,
                    data={
                        "text": session.final_text,
                        "model_text": response.text,
                        "verification_notice": verification_notice,
                        "execution_end_source": decision.source,
                        "task_completion": task_state["status"],
                        "plan_summary": task_state,
                        "verification": rt._verification_summary(session),
                        "development_verification": development_summary,
                        "final_step_id": step.step_id,
                        "diff_revision": diff.revision,
                        "changed_paths": list(diff.paths),
                    },
                )
                rt._release_step_context(step)
                return rt._result(session)
        except ModelCancelled:
            token.cancel()
            rt._cancel_if_requested(session, token)
        except ModelAdmissionRefused as exc:
            # Nothing was sent, so history is whole. A budget stop is a limit,
            # not a failure: the work so far stays usable once budget is added.
            return rt._limit(session, str(exc), "admission")
        except Exception as exc:
            # A cancelled turn raises like any other failure. Reporting it as
            # FAILED loses the distinction the caller acts on, so cancellation is
            # resolved first.
            if token.cancelled:
                rt._cancel_if_requested(session, token)
            else:
                session.status = AgentStatus.FAILED
                session.error = f"{type(exc).__name__}: {exc}"
                # A turn that dies mid tool call leaves calls without results.
                # Carrying that into the next turn poisons the model's history.
                session.messages = list(
                    repair_tool_history(
                        session.messages,
                        max_tool_result_chars=rt.limits.max_tool_result_chars,
                    ).messages
                )
                rt._release_turn_steps(session)
                rt.store.save(session)
                rt._emit_event(session, Event.TURN_FAILED, data={"error": session.error,
                    "provider_status_code": getattr(exc, "status_code", None),
                    "retryable": getattr(exc, "retryable", None),
                    # The provider failed, not the work: callers decide on this, not on the message text.
                    "provider_failure": isinstance(exc, (AITransportError, ModelRequestTimeout)),
                    # The account's balance ran out: it comes back when the person tops up or the quota
                    # resets, so unattended work waits for it instead of giving up after a few tries.
                    "quota_exhausted": isinstance(exc, AIQuotaExceeded),
                    "resume": {"durable_history_preserved": True, "new_turn_required": True}})
        return rt._result(session)
