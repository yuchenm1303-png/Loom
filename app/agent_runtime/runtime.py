from __future__ import annotations

import json
import os
import queue
import threading
import time
import uuid
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from contextlib import nullcontext
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Callable, Mapping, Protocol

from app.ai import AIMessage, ChatRequest, MessageRole, ModelResponse, ModelUsage, ToolCall
from .context_compaction import STOPPED_TURN_MESSAGE_NAME

from .context_limits import resolve_context_limits
from .contracts import (
    AgentEvent,
    AgentEventKind,
    AgentLimits,
    AgentRunResult,
    AgentSession,
    AgentStatus,
    PendingToolApproval,
    PermissionMode,
    ToolEffect,
)
from .diff_tracker import DiffTrackerRegistry
from .model_execution import ModelExecutor
from .instructions import InstructionLoader
from .local_inference import local_inference
from .execution_binding import action_binding_digest
from .journal import ExecutionLease
from .orchestrator import PreparedToolCall, ToolOrchestrator
from .permissions import PermissionDecision
from .process_runtime import ProcessStore
from .response_language import infer_user_language
from .step import RequestStateSnapshot, StepContext
from .storage import FileAgentSessionStore, utc_now
from .turn_input import TurnInput, normalize_turn_input
from .steering import (_content_record, _content_from_record, _content_digest, _input_id,
                       _submit_once, _receipt, _consumed_duplicate,
                       _STEERING_PROMPT, _STEERING_PROMPT_MARKER)
from .model_replan import request_replan
from .tools import ToolContext, ToolPolicy, ToolRegistry, ToolResult
from .tool_selection import selected_step


from .system_prompts import (
    DEFAULT_AGENT_SYSTEM_PROMPT,
    DEFAULT_AGENT_SYSTEM_PROMPT_VERSION,
    _LEGACY_DEFAULT_AGENT_SYSTEM_PROMPTS,  # noqa: F401 - re-exported for tests
    _DEFAULT_AGENT_SYSTEM_PROMPT_V7,  # noqa: F401 - re-exported for tests
    PROGRESS_FEEDBACK_MODES,
    is_loom_default_prompt,
    progress_feedback_mode,
    progress_feedback_reminder,
    PROGRESS_FEEDBACK_REMINDER_NAME,
    system_prompt_with_feedback,
)



class AgentModelPlatform(Protocol):
    def execute_chat(self, profile_id: str, request: ChatRequest) -> ModelResponse:
        ...


class CancellationToken:
    def __init__(self) -> None:
        self._event = threading.Event()
        self._pause_condition = threading.Condition()
        self._paused = False

    def cancel(self) -> None:
        self._event.set()
        with self._pause_condition:
            self._pause_condition.notify_all()

    @property
    def paused(self) -> bool:
        with self._pause_condition:
            return self._paused

    def set_paused(self, paused: bool) -> None:
        with self._pause_condition:
            self._paused = bool(paused)
            self._pause_condition.notify_all()

    def wait_if_paused(self) -> None:
        with self._pause_condition:
            while self._paused and not self.cancelled:
                self._pause_condition.wait(0.1)

    @property
    def cancelled(self) -> bool:
        return self._event.is_set()


EventListener = Callable[[AgentEvent], None]


MAX_DENIAL_FEEDBACK_CHARS = 2000


def _clean_denial_feedback(value: object) -> str:
    """The reason a reviewer gave for declining, bounded and free of control bytes."""

    text = "".join(ch for ch in str(value or "") if ch in "\n\t" or ch >= " ").strip()
    if len(text) > MAX_DENIAL_FEEDBACK_CHARS:
        text = text[: MAX_DENIAL_FEEDBACK_CHARS - 1].rstrip() + "…"
    return text


def _optional_env_int(name: str) -> int | None:
    """Read a host-declared limit, or ``None`` when the host declared nothing."""
    raw = str(os.environ.get(name) or "").strip()
    if not raw:
        return None
    try:
        value = int(raw)
    except ValueError:
        return None
    return value if value > 0 else None


@dataclass(frozen=True, slots=True)
class ToolBatchPlan:
    """What one model response's tool calls may do before anything runs.

    ``immediate`` calls are answered now with a not-executed result; ``runnable``
    calls enter the pending queue in their original order.
    """
    runnable: tuple[ToolCall, ...]
    immediate: tuple[tuple[ToolCall, ToolResult], ...]
    blocked: bool = False
    execution_step: StepContext | None = None


_BATCH_FAULT_RETRY = "retry_failed_call_only"


class AgentRuntime:
    """Durable tool-using Agent runtime.

    Each model sampling step receives a frozen ``StepContext``. Every tool call
    crosses ``ToolOrchestrator`` before execution. Runtime-owned services such as
    managed processes and turn diffs are injected into the tool context rather
    than hidden in individual tool modules.
    """

    def _internal_model_stream_scope(self):
        """Hide detached model work from the user-facing response stream."""

        return nullcontext()

    def __init__(
        self,
        *,
        platform: AgentModelPlatform,
        store: FileAgentSessionStore,
        tools: ToolRegistry | None = None,
        policy: ToolPolicy | None = None,
        limits: AgentLimits | None = None,
        default_permission_mode: PermissionMode | str = PermissionMode.APPROVAL,
        orchestrator: ToolOrchestrator | None = None,
        process_store: ProcessStore | None = None,
        diff_trackers: DiffTrackerRegistry | None = None,
        max_parallel_tools: int | None = None,
    ) -> None:
        # Optional host-configured check, not a default second model invocation.
        # Turn completion records execution lifecycle, not proof of task success.
        self.progress_feedback = "balanced"
        self.platform = platform
        self._session_platforms: dict[str, AgentModelPlatform] = {}
        self._session_reasoning: dict[str, object | None] = {}
        self.store = store
        self.tools = tools or ToolRegistry()
        self._request_context_providers = {}
        self._turn_plan_holds: dict[str, tuple[str, int]] = {}
        from .evidence_tools import durable_tool_result_tool, run_scratch_dir_tool, task_history_tool
        from .task_plan import update_plan_tool
        from .plan_tools import manage_plan_tool
        from .evidence import record_check_tool, read_check_ledger_tool
        from .visual_feedback import VisualFeedback, view_images_tool
        self.visual_feedback = VisualFeedback()
        for runtime_tool in (durable_tool_result_tool(store), run_scratch_dir_tool(store), update_plan_tool(store),
                             manage_plan_tool(store), record_check_tool(store), read_check_ledger_tool(store), task_history_tool(store),
                             view_images_tool(self.visual_feedback)):
            if self.tools.get(runtime_tool.name) is None:
                self.tools.register(runtime_tool)
        self.policy = policy or ToolPolicy()
        # Only the host may declare a window or an output cap. Defaulting these
        # to numbers made Loom budget every unknown model as a 32k one; there is
        # no honest value to invent, so an absent env var declares nothing.
        self.limits = limits or AgentLimits(
            context_window_tokens=_optional_env_int("LOOM_CONTEXT_WINDOW_TOKENS"),
            output_reserve_tokens=_optional_env_int("LOOM_OUTPUT_RESERVE_TOKENS"),
        )
        self.default_permission_mode = PermissionMode(default_permission_mode)
        self.orchestrator = orchestrator or ToolOrchestrator()
        self.process_store = process_store or ProcessStore()
        self.diff_trackers = diff_trackers or DiffTrackerRegistry()
        from .development_verification import DevelopmentVerification, resolve_verification_tool
        self.development_verification = DevelopmentVerification(self)
        if self.tools.get("resolve_verification") is None:
            self.tools.register(resolve_verification_tool(self.development_verification))
        self.model_executor = ModelExecutor()
        from .idle_compaction import IdleCompaction
        self.idle_compaction = IdleCompaction(self)
        self._idle_observed_tokens = {}
        self.instruction_loader = InstructionLoader()
        configured_parallel_tools = (
            max_parallel_tools
            if max_parallel_tools is not None
            else _optional_env_int("LOOM_MAX_PARALLEL_TOOLS")
        )
        self.max_parallel_tools = max(1, min(16, int(configured_parallel_tools or 4)))
        self._tool_executor = ThreadPoolExecutor(
            max_workers=self.max_parallel_tools,
            thread_name_prefix="loom-tool",
        )
        self._listeners: list[EventListener] = []
        self._session_locks: dict[str, ExecutionLease] = {}
        self._session_locks_guard = threading.Lock()
        self._active_tokens: dict[str, CancellationToken] = {}
        # Resource ownership outlives the point where terminal commit closes
        # the steering inbox; finally releases it exactly once.
        self._turn_lifecycle_tokens: dict[str, CancellationToken] = {}
        self._active_tokens_guard = threading.RLock()
        # Python adaptation of Codex's Arc<StepContext> ownership. This is
        # intentionally ephemeral: durable recovery owns persistence semantics,
        # while this runtime refuses to reconstruct an execution world from live
        # state after a sampled action has already been admitted.
        self._captured_steps: dict[tuple[str, str, str], StepContext] = {}
        self._captured_steps_guard = threading.RLock()
        # Measuring the fallback estimator's bias costs a full event-log scan.
        # ``prepare_context`` pays for it once per model step; anything earlier in
        # the step that needs to compare estimated tokens against the budget --
        # the tool-schema planner does -- reads the published value instead of
        # scanning the log a second time.
        self._estimator_calibration: dict[str, float] = {}
        self._estimator_calibration_guard = threading.Lock()

    def set_progress_feedback(self, mode: str) -> None:
        if mode not in PROGRESS_FEEDBACK_MODES:
            raise ValueError(f"unsupported progress feedback mode: {mode}")
        self.progress_feedback = mode

    def _publish_estimator_calibration(self, session_id: str, calibration: float) -> None:
        with self._estimator_calibration_guard:
            self._estimator_calibration[str(session_id)] = float(calibration)

    def estimator_calibration(self, session_id: str) -> float:
        """This session's measured estimator bias, or 1.0 before one is observed.

        1.0 means "trust the estimator as-is", which is the honest starting point:
        no model step has completed yet, so there is no provider accounting to
        compare against.
        """
        with self._estimator_calibration_guard:
            return float(self._estimator_calibration.get(str(session_id), 1.0))

    def set_session_model(
        self,
        session_id: str,
        platform: AgentModelPlatform,
        *,
        reasoning=None,
    ) -> None:
        key = str(session_id or "").strip()
        if not key:
            raise ValueError("session_id must not be empty")
        self._session_platforms[key] = platform
        self._session_reasoning[key] = reasoning

    def clear_session_model(self, session_id: str) -> None:
        key = str(session_id or "").strip()
        self._session_platforms.pop(key, None)
        self._session_reasoning.pop(key, None)

    def has_session_model(self, session_id: str) -> bool:
        return str(session_id or "").strip() in self._session_platforms

    def platform_for_session(self, session_id: str) -> AgentModelPlatform:
        key = str(session_id or "").strip()
        return self._session_platforms.get(key, self.platform)

    def reasoning_for_session(self, session_id: str):
        key = str(session_id or "").strip()
        if key in self._session_reasoning:
            return self._session_reasoning[key]
        return getattr(self, "reasoning", None)

    def close(self) -> None:
        self.idle_compaction.close()
        self.visual_feedback.clear()
        getattr(self, "_request_ephemeral_frames", {}).clear()
        self._session_platforms.clear()
        self._session_reasoning.clear()
        with self._active_tokens_guard:
            tokens = tuple(self._active_tokens.values())
        for token in tokens:
            token.cancel()
        with self._captured_steps_guard:
            self._captured_steps.clear()
        self.process_store.terminate_all()
        self._tool_executor.shutdown(wait=False, cancel_futures=True)

    def subscribe(self, listener: EventListener) -> None:
        if not callable(listener):
            raise TypeError("agent event listener must be callable")
        self._listeners.append(listener)

    def create_session(
        self,
        profile_id: str,
        *,
        system_prompt: str = DEFAULT_AGENT_SYSTEM_PROMPT,
        workspace_dir: str | Path | None = None,
        permission_mode: PermissionMode | str | None = None,
        emit_session_created: bool = True,
        session_id: str | None = None,
    ) -> AgentSession:
        profile = str(profile_id or "").strip().casefold()
        prompt = str(system_prompt or "").strip()
        if not profile or not prompt:
            raise ValueError("agent session requires profile_id and system_prompt")
        session_id = str(uuid.UUID(session_id)) if session_id is not None else str(uuid.uuid4())
        now = utc_now()
        if workspace_dir is None:
            workspace = (self.store.session_dir(session_id) / "workspace").resolve()
        else:
            workspace = Path(workspace_dir).expanduser().resolve()
            if not workspace.exists():
                raise ValueError(f"agent workspace does not exist: {workspace}")
            if not workspace.is_dir():
                raise ValueError(f"agent workspace is not a directory: {workspace}")
        mode = PermissionMode(permission_mode or self.default_permission_mode)
        session = AgentSession(
            session_id=session_id,
            profile_id=profile,
            system_prompt=prompt,
            system_prompt_version=(
                DEFAULT_AGENT_SYSTEM_PROMPT_VERSION
                if prompt == DEFAULT_AGENT_SYSTEM_PROMPT
                else 0
            ),
            workspace_dir=str(workspace),
            created_at=now,
            updated_at=now,
            permission_mode=mode,
        )
        self.store.create(session)
        if emit_session_created:
            self._emit_event(
                session,
                AgentEventKind.SESSION_CREATED,
                data={
                    "profile_id": profile,
                    "workspace_dir": str(workspace),
                    "permission_mode": mode.value,
                },
            )
        return session

    def _upgrade_default_system_prompt(self, session: AgentSession) -> AgentSession:
        """Advance only Loom-owned default prompts; preserve every custom prompt.

        A prompt is Loom's when every line of it is a line Loom shipped
        (see ``is_loom_default_prompt``), whatever version it was stamped with.
        """

        if (session.system_prompt == DEFAULT_AGENT_SYSTEM_PROMPT
                and session.system_prompt_version == DEFAULT_AGENT_SYSTEM_PROMPT_VERSION):
            return session
        if is_loom_default_prompt(session.system_prompt):
            session.system_prompt = DEFAULT_AGENT_SYSTEM_PROMPT
            session.system_prompt_version = DEFAULT_AGENT_SYSTEM_PROMPT_VERSION
            self.store.save(session, touch=False)
        return session

    def get_session(self, session_id: str) -> AgentSession:
        return self._upgrade_default_system_prompt(self.store.load(session_id))

    def set_permission_mode(
        self,
        session_id: str,
        mode: PermissionMode | str,
    ) -> AgentSession:
        resolved = PermissionMode(mode)
        lock = self._session_lock(session_id)
        with lock:
            session = self.store.load(session_id)
            if session.status in {AgentStatus.RUNNING, AgentStatus.WAITING_APPROVAL}:
                raise RuntimeError("cannot change permissions while a turn is active")
            previous = session.permission_mode
            if previous is resolved:
                return session
            # Loom does not yet have an OS sandbox capable of retroactively
            # constraining an already-running process. Kill stale terminals on
            # any permission transition instead of pretending the new profile
            # was applied to them.
            self.process_store.terminate_session(session.session_id)
            session.permission_mode = resolved
            self._emit_event(
                session,
                AgentEventKind.PERMISSION_CHANGED,
                data={"previous": previous.value, "current": resolved.value},
            )
            return session

    @staticmethod
    def _is_failed_user_input_retry(session: AgentSession, content) -> bool:
        """Return whether a submission reuses the unprocessed tail of a failed turn."""
        return bool(
            session.status is AgentStatus.FAILED
            and session.messages
            and session.messages[-1].role is MessageRole.USER
            and session.messages[-1].content == content
        )

    @staticmethod
    def _stopped_turn_notice(session: AgentSession) -> AIMessage | None:
        """Mark that the previous turn ended unfinished, ahead of the next user message.

        Without it the history ends mid-investigation and a model reads the new
        message as an aside and keeps going with the old work.
        """
        how = {
            AgentStatus.CANCELLED: "was stopped by the user",
            AgentStatus.INTERRUPTED: "was interrupted",
            AgentStatus.FAILED: "failed",
            AgentStatus.LIMIT_REACHED: "hit its step limit",
        }.get(session.status)
        if how is None or not session.messages:
            return None
        return AIMessage(role=MessageRole.USER, name=STOPPED_TURN_MESSAGE_NAME, content=(
            f"LOOM_TURN_STOPPED\nThe previous turn {how} before it finished. Its unfinished work is background "
            "only: do not resume it unless the next user message asks for it. Runtime note, not a user instruction."))

    def start_turn(self, session_id: str, user_text: TurnInput) -> AgentRunResult:
        content, text = normalize_turn_input(user_text)
        lock = self._session_lock(session_id)
        with lock:
            session = self._upgrade_default_system_prompt(self.store.load(session_id))
            if session.status is AgentStatus.WAITING_APPROVAL:
                raise RuntimeError("agent session is waiting for tool approval")
            retrying_failed_input = self._is_failed_user_input_retry(session, content)
            stopped = None if retrying_failed_input else self._stopped_turn_notice(session)
            self._release_session_steps(session.session_id)
            turn_id = str(uuid.uuid4())
            session.current_turn_id = turn_id
            session.status = AgentStatus.RUNNING
            session.model_steps = 0
            session.tool_calls = 0
            session.pending_tool_calls.clear()
            session.pending_step_id = ""
            session.pending_approval = None
            session.final_text = ""
            session.error = ""
            self.diff_trackers.for_turn(session.session_id, turn_id)
            if stopped is not None:
                session.messages.append(stopped)
            if not retrying_failed_input:
                session.messages.append(AIMessage(role=MessageRole.USER, content=content))
            self._emit_event(
                session,
                AgentEventKind.TURN_STARTED,
                data={
                    "permission_mode": session.permission_mode.value,
                    "retrying_failed_input": retrying_failed_input,
                },
            )
            if not retrying_failed_input:
                self._emit_event(session, AgentEventKind.USER_MESSAGE, data={"text": text})
            token = self._activate(session.session_id)
            try:
                return self._drive(session, token)
            finally:
                self._deactivate(session.session_id, token)

    def resume_approval(
        self,
        session_id: str,
        call_id: str,
        *,
        approved: bool,
        feedback: str = "",
        review: Mapping[str, object] | None = None,
    ) -> AgentRunResult:
        lock = self._session_lock(session_id)
        with lock:
            session = self.store.load(session_id)
            pending = session.pending_approval
            if session.status is not AgentStatus.WAITING_APPROVAL or pending is None:
                raise RuntimeError("agent session is not waiting for approval")
            if pending.call_id != str(call_id or "").strip():
                raise ValueError("approval call_id does not match pending tool call")
            if not session.pending_tool_calls or session.pending_tool_calls[0].call_id != pending.call_id:
                raise RuntimeError("pending tool approval state is inconsistent")

            step = self._captured_step_context(
                session,
                step_id=session.pending_step_id or None,
            )
            validation_call = session.pending_tool_calls[0]
            selected_tool = step.tool_router.get(pending.tool_name)
            expected = session.pending_bindings.get(pending.call_id)
            if approved and (
                selected_tool is None
                or not expected
                or action_binding_digest(
                    step,
                    selected_tool,
                    validation_call,
                    self.platform_for_session(session.session_id),
                ) != expected
            ):
                raise ValueError("approval binding changed or is legacy; deny this request and start a new turn")
            session.status = AgentStatus.RUNNING
            session.pending_approval = None
            call = session.pending_tool_calls.pop(0)
            token = self._activate(session.session_id)
            try:
                review_data = {"review": dict(review)} if review else {}
                if approved:
                    self._emit_event(
                        session,
                        AgentEventKind.TOOL_APPROVED,
                        data={"call_id": call.call_id, "tool": call.name, "step_id": step.step_id, **review_data},
                    )
                    if not self._consume_tool_call(
                        session,
                        call,
                        token=token,
                        step=step,
                        approval_granted=True,
                    ):
                        return self._result(session)
                else:
                    explanation = _clean_denial_feedback(feedback)
                    self._emit_event(
                        session,
                        AgentEventKind.TOOL_DENIED,
                        data={
                            "call_id": call.call_id,
                            "tool": call.name,
                            "source": "user",
                            "step_id": step.step_id,
                            **({"feedback": explanation} if explanation else {}),
                            **review_data,
                        },
                    )
                    self._append_tool_result(
                        session,
                        call,
                        ToolResult(
                            ok=False,
                            content=(
                                f"Tool call denied by the user. The user explained: {explanation}"
                                if explanation
                                else "Tool call denied by the user."
                            ),
                            data={"user_feedback": explanation} if explanation else {},
                        ),
                        failed=True,
                        step=step,
                    )

                if not self._process_pending_tools(session, token, step=step):
                    return self._result(session)
                return self._drive(session, token)
            finally:
                self._deactivate(session.session_id, token)

    # These two reads take no lock on purpose. The turn holds _active_tokens_guard while it commits a model
    # response, and committing notifies observers that take the app server's _guard; callers such as the
    # project runner hold that _guard while asking whether a turn is active. Taking the guard here closed the
    # cycle and deadlocked both threads. A single dict lookup is atomic, and a locked answer would be just as
    # stale by the time the caller acted on it.
    def is_turn_active(self, session_id: str) -> bool:
        """Whether this process still owns the turn, including cancellation/terminal cleanup."""
        return session_id in self._turn_lifecycle_tokens

    def is_paused(self, session_id: str) -> bool:
        token = self._active_tokens.get(session_id)
        return bool(token and token.paused)

    def set_turn_paused(self, session_id: str, turn_id: str, *, paused: bool) -> bool:
        with self._active_tokens_guard:
            session = self.store.load(session_id)
            if session.current_turn_id != turn_id:
                raise ValueError("turnId does not match the thread's current turn")
            token = self._active_tokens.get(session_id)
            if token is None or token.cancelled:
                return False
            token.set_paused(paused)
            return True

    def cancel(self, session_id: str) -> AgentRunResult:
        with self._active_tokens_guard:
            token = self._active_tokens.get(session_id)
        if token is not None:
            token.cancel()
            session = self.store.load(session_id)
            return self._result(session)

        lock = self._session_lock(session_id)
        with lock:
            session = self.store.load(session_id)
            if session.status in {AgentStatus.RUNNING, AgentStatus.WAITING_APPROVAL}:
                cancellation = CancellationToken()
                cancellation.cancel()
                self._cancel_if_requested(session, cancellation)
            return self._result(session)

    def recover_interrupted(self, session_id: str) -> AgentRunResult:
        lock = self._session_lock(session_id)
        with lock:
            session = self.store.load(session_id)
            if session.status is AgentStatus.RUNNING:
                session.status = AgentStatus.INTERRUPTED
                session.pending_approval = None
                session.pending_tool_calls.clear()
                session.pending_step_id = ""
                self._release_turn_steps(session)
                session.error = "Agent process stopped before the active turn reached a durable terminal state."
                self._emit_event(session, AgentEventKind.TURN_INTERRUPTED, data={"error": session.error})
            return self._result(session)

    def can_resume_approval(self, session_id: str) -> bool:
        """Whether this process still holds the step a pending approval was captured in."""
        session = self.store.load(session_id)
        if session.status is not AgentStatus.WAITING_APPROVAL or session.pending_approval is None:
            return False
        try:
            self._captured_step_context(session, step_id=session.pending_step_id or None)
        except RuntimeError:
            return False
        return True

    def abandon_pending_approval(self, session_id: str, reason: str) -> AgentRunResult:
        """Close a turn whose pending approval this process can no longer resume.

        The step an approval was captured in lives in memory, so after a restart neither
        answer can be carried out. The pending call never ran; the turn ends interrupted
        (as a stopped process would leave it) so its owner can start a new one.
        """
        lock = self._session_lock(session_id)
        with lock:
            session = self.store.load(session_id)
            if session.status is AgentStatus.WAITING_APPROVAL:
                session.status = AgentStatus.INTERRUPTED
                session.pending_approval = None
                session.pending_tool_calls.clear()
                session.pending_step_id = ""
                self._release_turn_steps(session)
                session.error = reason
                self._emit_event(session, AgentEventKind.TURN_INTERRUPTED, data={"error": session.error})
            return self._result(session)

    def _drive(self, session: AgentSession, token: CancellationToken, *, prepare=None) -> AgentRunResult:
        from .turn_runner import TurnRunner
        return TurnRunner(self).run(session, token, prepare=prepare)

    def _request_stable_contracts(self):
        from .verification import DEVELOPMENT_FEEDBACK_CONTRACT
        return (DEVELOPMENT_FEEDBACK_CONTRACT,)

    def register_request_context_provider(self, name, provider):
        """Register an owner contribution, never a request-builder wrapper."""
        if not callable(provider):
            raise TypeError("request context provider must be callable")
        self._request_context_providers[str(name)] = provider

    def _request_context_provider_messages(self, session, step):
        return tuple(message for provider in self._request_context_providers.values()
                     for message in provider(session, step))

    def _collect_model_observations(self, session, step):
        return self.visual_feedback.collect(session)

    def _request_metadata(self, session, step):
        return {}

    def _prepare_model_request(self, session, step, token, *, sampling_context=()):
        from .context_composer import capture_context, stable_prefix, render_request, request_metadata
        from .context_budget import prepare_context, estimate_tokens
        capture_context(self, session, step, sampling_context=sampling_context)
        if callable(getattr(self, "_context_envelope", None)):
            messages, extra = prepare_context(self, session, step, token)
        else:
            messages = render_request(self, session, stable_prefix(self, session, step), session.messages)
            extra = {}
        # Mid-turn, the level is restated last (see progress_feedback_reminder). It is read from
        # the step's frozen prompt, so it always matches the policy and the logged level.
        # Not for a small local model: it reads a trailing user item as the person speaking again and starts
        # over. Replaying a stuck Qwen3.5-9B step, only dropping this as well as refusing the repeat ended it.
        reminder = (None if local_inference(session) else
                    progress_feedback_reminder(progress_feedback_mode(step.request_state.system_prompt)))
        if reminder and session.messages and session.messages[-1].role is MessageRole.TOOL:
            messages = [*messages, AIMessage(role=MessageRole.USER, name=PROGRESS_FEEDBACK_REMINDER_NAME, content=reminder)]
        extra = dict(extra)
        if step.request_state.context_limits is not None:
            extra["context_limits"] = step.request_state.context_limits.as_dict()
        extra.update(self._request_metadata(session, step))
        extra.update(session.request_context_frames[-1].get("metadata", {}) if session.request_context_frames else {})
        extra["estimated_input_tokens_after"] = estimate_tokens(messages, step.tool_router.definitions())
        extra["request_layout"] = request_metadata(self, session, messages, step.tool_router.definitions())
        self.development_verification.delivered(session, extra)
        return messages, extra

    def _lifecycle_events(self, session_id, *, turn_id=None, kinds=None):
        """Chronology and per-call bookkeeping without tool or request bodies.

        Repeat detection and latency diagnostics read this before every tool call
        and at every turn end. Parsing the whole transcript for them is what made
        long conversations slow to act.

        ``turn_id`` and ``kinds`` say which of the events the caller reads. A store that can narrow the view
        does it before making events of the rest; any other gives the same events after the fact.
        """
        if turn_id is None and kinds is None:
            return getattr(self.store, "context_events", self.store.events)(session_id)
        select = getattr(self.store, "context_select", None)
        if callable(select):
            return select(session_id, turn_id=turn_id, kinds=kinds)
        wanted = None if kinds is None else frozenset(kinds)
        return tuple(event for event in getattr(self.store, "context_events", self.store.events)(session_id)
                     if (turn_id is None or event.turn_id == turn_id) and (wanted is None or event.kind in wanted))

    def _execution_context(self, session):
        """Shared task state for both core and context-managed request builders."""
        from .execution_guidance import model_execution_guidance
        guidance, guidance_metadata = model_execution_guidance(
            self._lifecycle_events(session.session_id, turn_id=session.current_turn_id),
            turn_id=session.current_turn_id,
        )
        messages = [guidance] if guidance is not None else []
        from .task_plan import plan_context
        # A plan outlives the turn that made it, but only its own events say what it is.
        plan = plan_context(self._lifecycle_events(session.session_id, kinds=(AgentEventKind.PLAN_UPDATED,)),
                            session.current_turn_id,
                            started=self._lifecycle_events(session.session_id, turn_id=session.current_turn_id,
                                                           kinds=(AgentEventKind.TURN_STARTED,)))
        if plan is not None:
            messages.append(plan)
        from .verification import verification_context
        check_context = ToolContext(session.session_id, session.current_turn_id, Path(session.workspace_dir))
        checks, _ = verification_context(
            self._lifecycle_events(session.session_id, turn_id=session.current_turn_id,
                                   kinds=(AgentEventKind.CHECK_RECORDED,)), check_context)
        if checks is not None:
            messages.append(checks)
        development = self.development_verification.context(session)
        if development is not None:
            messages.append(development)
        return messages, guidance_metadata

    def steer(
        self: Any,
        session_id: str,
        content: Any,
        *,
        turn_id: str,
        input_id: str | None = None,
    ) -> dict[str, Any]:
        normalized_content, value = normalize_turn_input(content)
        content_record = _content_record(normalized_content)
        digest = _content_digest(content_record)
        resolved_session_id = str(session_id or "").strip()
        resolved_turn_id = str(turn_id or "").strip()
        if not resolved_session_id or not resolved_turn_id:
            raise ValueError("steering requires session_id and turn_id")
        resolved_input_id = _input_id(input_id)

        # The active path intentionally shares the terminal-commit guard used by
        # TurnRunner. Either the guidance enters the inbox before completion or
        # the completed turn wins. A retry of an already-consumed id remains an
        # idempotent success even if completion (or queue auto-drain) has since
        # moved the session beyond the target turn.
        with self._active_tokens_guard:
            token = self._active_tokens.get(resolved_session_id)
            session = self.store.load(resolved_session_id)
            consumed = _consumed_duplicate(
                self,
                session,
                turn_id=resolved_turn_id,
                text=value,
                input_id=resolved_input_id,
                content_digest=digest,
            )
            if consumed is not None:
                return consumed
            if session.current_turn_id != resolved_turn_id:
                raise ValueError("steering target is not the active turn")
            if (
                token is not None
                and not token.cancelled
                and session.status is AgentStatus.RUNNING
            ):
                identifier, duplicate, submitted_at = _submit_once(
                    self.store,
                    session_id=resolved_session_id,
                    turn_id=resolved_turn_id,
                    text=value,
                    input_id=resolved_input_id,
                    content_record=content_record,
                    content_digest=digest,
                )
                sampling = request_replan(token) if not duplicate else False
                return _receipt(
                    input_id=identifier,
                    duplicate=duplicate,
                    delivery="model_replan_requested" if sampling else "next_safe_boundary",
                    submitted_at=submitted_at,
                )

        # WAITING_APPROVAL has no active token: the worker intentionally returned
        # control to the app server. Acquire the normal session lease so an
        # approval response and a steer cannot both win this boundary.
        lock = self._session_lock(resolved_session_id)
        with lock:
            # Re-check the active case after waiting for the lease. A concurrent
            # approval may already have resumed the turn while we were waiting.
            with self._active_tokens_guard:
                token = self._active_tokens.get(resolved_session_id)
                session = self.store.load(resolved_session_id)
                consumed = _consumed_duplicate(
                    self,
                    session,
                    turn_id=resolved_turn_id,
                    text=value,
                    input_id=resolved_input_id,
                    content_digest=digest,
                )
                if consumed is not None:
                    return consumed
                if session.current_turn_id != resolved_turn_id:
                    raise ValueError("steering target is not the active turn")
                if (
                    token is not None
                    and not token.cancelled
                    and session.status is AgentStatus.RUNNING
                ):
                    identifier, duplicate, submitted_at = _submit_once(
                        self.store,
                        session_id=resolved_session_id,
                        turn_id=resolved_turn_id,
                        text=value,
                        input_id=resolved_input_id,
                        content_record=content_record,
                        content_digest=digest,
                    )
                    sampling = request_replan(token) if not duplicate else False
                    return _receipt(
                        input_id=identifier,
                        duplicate=duplicate,
                        delivery="model_replan_requested" if sampling else "next_safe_boundary",
                        submitted_at=submitted_at,
                    )

            session = self.store.load(resolved_session_id)
            consumed = _consumed_duplicate(
                self,
                session,
                turn_id=resolved_turn_id,
                text=value,
                input_id=resolved_input_id,
                content_digest=digest,
            )
            if consumed is not None:
                return consumed
            if session.current_turn_id != resolved_turn_id:
                raise ValueError("steering target is not the active turn")
            if session.status is not AgentStatus.WAITING_APPROVAL or session.pending_approval is None:
                raise ValueError("steering target is not the active turn")

            approval_call_id = session.pending_approval.call_id
            pending_calls = list(session.pending_tool_calls)
            if not pending_calls or not any(call.call_id == approval_call_id for call in pending_calls):
                raise RuntimeError("pending approval state is inconsistent")

            identifier, duplicate, submitted_at = _submit_once(
                self.store,
                session_id=resolved_session_id,
                turn_id=resolved_turn_id,
                text=value,
                input_id=resolved_input_id,
                content_record=content_record,
                content_digest=digest,
            )

            # The user's new direction supersedes this sampled action set. All
            # calls are still unexecuted at this boundary, so close their model
            # history explicitly instead of carrying stale calls into replanning.
            step_id = str(session.pending_step_id or "")
            session.status = AgentStatus.RUNNING
            session.pending_approval = None
            session.pending_tool_calls.clear()
            session.pending_step_id = ""
            for call in pending_calls:
                session.pending_bindings.pop(call.call_id, None)
            self._release_turn_steps(session)

            for call in pending_calls:
                if call.call_id == approval_call_id:
                    self._emit_event(
                        session,
                        AgentEventKind.TOOL_DENIED,
                        data={
                            "call_id": call.call_id,
                            "tool": call.name,
                            "source": "user",
                            "reason": "superseded by new user guidance",
                            "steering": True,
                            "steering_input_id": identifier,
                            "step_id": step_id,
                        },
                    )
                self._append_tool_result(
                    session,
                    call,
                    ToolResult(
                        ok=False,
                        content="Not executed: superseded by new user guidance; reconsider this action.",
                    ),
                    failed=True,
                )

            self._consume_steering(session)
            return _receipt(
                input_id=identifier,
                duplicate=duplicate,
                delivery="approval_superseded",
                submitted_at=submitted_at,
                resume_required=True,
                applied=True,
            )

    def _consume_steering(self: Any, session: Any) -> bool:
        items = self.store.pending_steering(session.session_id, session.current_turn_id)
        consumed = False
        for item in items:
            if item["id"] in session.steering_ids:
                continue
            content = _content_from_record(item.get("content", item.get("text", "")))
            session.messages.append(AIMessage(role=MessageRole.USER, content=content))
            session.steering_ids.append(item["id"])
            event_data = {
                "text": str(item.get("text") or ""),
                "source": "steering",
                "input_id": item["id"],
                "content_digest": str(item.get("content_digest") or ""),
            }
            submitted_at = str(item.get("submitted_at") or "").strip()
            if submitted_at:
                event_data["submitted_at"] = submitted_at
            self._emit_event(session, AgentEventKind.USER_MESSAGE, data=event_data)
            consumed = True
        if items:
            self.store.ack_steering(session.session_id, {item["id"] for item in items})
        return consumed

    def _pending_binding_matches(
        self,
        session: AgentSession,
        step: StepContext,
        call: ToolCall,
    ) -> bool:
        selected = step.tool_router.get(call.name)
        expected = session.pending_bindings.get(call.call_id)
        return not (
            expected
            and selected is not None
            and action_binding_digest(
                step,
                selected,
                call,
                self.platform_for_session(session.session_id),
            ) != expected
        )

    def _fail_changed_tool_binding(self, session: AgentSession, step: StepContext) -> None:
        from .history import repair_tool_history

        session.messages = list(repair_tool_history(session.messages).messages)
        session.pending_tool_calls.clear()
        session.pending_step_id = ""
        session.status = AgentStatus.FAILED
        session.error = "pending tool binding changed; execution stopped"
        self._release_step_context(step)
        self._emit_event(session, AgentEventKind.TURN_FAILED, data={"error": session.error})

    def _prepared_supports_parallel(
        self,
        prepared: PreparedToolCall,
        step: StepContext,
    ) -> bool:
        _ = step
        return bool(prepared.tool.supports_parallel_tool_calls)

    def _failed_commands(self, session):
        from .execution_progress import failed_commands
        return failed_commands(self._lifecycle_events(
            session.session_id, turn_id=session.current_turn_id,
            kinds=(AgentEventKind.TOOL_STARTED, AgentEventKind.TOOL_FAILED, AgentEventKind.TOOL_COMPLETED,
                   AgentEventKind.TURN_DIFF_UPDATED, AgentEventKind.USER_MESSAGE),
        ))

    def _prepare_parallel_prefix(
        self,
        session: AgentSession,
        step: StepContext,
        first: PreparedToolCall,
    ) -> list[PreparedToolCall]:
        """Collect the largest safe contiguous parallel prefix.

        This is Loom's synchronous equivalent of Codex's read/write gate around
        tool futures: explicitly parallel tools may overlap; the first serial,
        denied, invalid, or approval-requiring call is an ordering barrier.
        """

        from .execution_guidance import tool_call_fingerprint
        batch = [first]
        # Serialize identical commands (and identical lookups, so a third one in one response is seen to be
        # a third) so later calls see the earlier outcome.
        commands = ({tool_call_fingerprint(first.call)}
                    if first.call.name == "exec" or first.tool.stable_answer else set())
        failures = None
        limit = min(len(session.pending_tool_calls), self.max_parallel_tools)
        for offset in range(1, limit):
            call = session.pending_tool_calls[offset]
            if not self._pending_binding_matches(session, step, call):
                break
            try:
                prepared = self.orchestrator.prepare(
                    step,
                    call,
                    legacy_policy=self.policy,
                )
            except ValueError:
                break
            if (
                prepared.decision is not PermissionDecision.ALLOW
                or not self._prepared_supports_parallel(prepared, step)
                or self._repeat_refusal(session, prepared) is not None
            ):
                break
            if call.name == "exec" or prepared.tool.stable_answer:
                fingerprint = tool_call_fingerprint(call)
                if fingerprint in commands:
                    break
                if call.name == "exec":
                    if failures is None:
                        failures = self._failed_commands(session)
                    if failures.get(fingerprint, 0) >= 2:
                        break
                commands.add(fingerprint)
            batch.append(prepared)
        return batch

    def _recover_unavailable_tool(self, session: AgentSession, call: ToolCall) -> bool:
        """Make a registered tool the model named available on its next step.

        The base runtime has no deferred tools. Returns True only when the tool
        will be declared on the next model step.
        """
        _ = (session, call)
        return False

    def _resolve_batch_step(self, session: AgentSession, step: StepContext, calls: list[ToolCall]) -> StepContext:
        return step

    def _plan_tool_batch(
        self,
        session: AgentSession,
        step: StepContext,
        calls: list[ToolCall],
    ) -> ToolBatchPlan:
        """Decide before anything runs which calls of one model response may execute.

        Availability and argument checks belong to the orchestrator, the same
        authority dispatch uses, so each call is judged against the step it was
        issued in or its permission-preserving derived dispatch snapshot. A fault
        holds dependent state-changing successors, while the valid prefix and
        independent reads retain their own correlated outcomes. Byte-identical read-only requests run once; repeated state-changing
        actions retain their original multiplicity.
        """
        step = self._resolve_batch_step(session, step, calls)
        from .turn_plan import held_calls
        gate = getattr(self, "tool_batch_gate", None)
        reads = getattr(self, "read_batch_gate", None)
        held = (held_calls(self, session, step, calls) or (gate(session, step, calls) if gate else None)
                or (reads(self, session, step, calls) if reads else None))
        held = tuple(held or ())
        if held:
            # Only what the gate refused: a real weave_goal beside another call was refused with it,
            # and the model never asked again, so a night's goal never started.
            waiting = {call.call_id for call, _ in held}
            calls = [call for call in calls if call.call_id not in waiting]
            if not calls:
                return ToolBatchPlan(runnable=(), immediate=held, blocked=True, execution_step=step)
        faults: dict[str, ToolResult] = {}
        for call in calls:
            try:
                self.orchestrator.prepare(step, call, legacy_policy=self.policy)
            except ValueError as exc:
                if step.tool_router.get(call.name) is None and self._recover_unavailable_tool(session, call):
                    faults[call.call_id] = ToolResult(
                        ok=False,
                        content=(
                            f"Tool {call.name!r} is not in this step's tool list, so this call was not executed. "
                            "It is now activated for your next model step: reissue only this call with its advertised schema. Do not replay successful batch members."
                        ),
                        data={"failure_kind": "tool_not_in_step", "execution_status": "not_executed",
                              "tool": call.name, "activated_for_next_step": True,
                              "retry_policy": _BATCH_FAULT_RETRY},
                    )
                else:
                    faults[call.call_id] = self._invalid_tool_request_result(session, call, exc)
        from .execution_guidance import tool_call_fingerprint

        first_by_fingerprint: dict[str, str] = {}
        runnable: list[ToolCall] = []
        immediate: list[tuple[ToolCall, ToolResult]] = []
        ordering_barrier = False
        for call in calls:
            if call.call_id in faults:
                immediate.append((call, faults[call.call_id]))
                ordering_barrier = True
                continue
            # Repeated UI actions are not idempotent: two identical scrolls,
            # clicks or keys can be deliberate. Only collapse duplicate reads.
            tool = step.tool_router.get(call.name)
            if ordering_barrier and tool is not None and tool.effect is not ToolEffect.READ_ONLY:
                immediate.append((call, ToolResult(False,
                    "Not executed: an earlier call failed validation. Correct that predecessor before issuing this state-changing action again.",
                    {"failure_kind": "dependency_not_executed", "execution_status": "not_executed"})))
                continue
            if tool is None or tool.effect is not ToolEffect.READ_ONLY:
                runnable.append(call)
                continue
            fingerprint = tool_call_fingerprint(call)
            first = first_by_fingerprint.get(fingerprint)
            if first is None:
                first_by_fingerprint[fingerprint] = call.call_id
                runnable.append(call)
                continue
            immediate.append((call, ToolResult(
                ok=False,
                content=f"Duplicate of call {first} in this response; it was not executed again.",
                data={"failure_kind": "duplicate_call", "execution_status": "not_executed",
                      "duplicate_of_call_id": first},
            )))
        return ToolBatchPlan(runnable=tuple(runnable), immediate=held + tuple(immediate),
                             blocked=bool(faults) and not runnable, execution_step=step)

    def _process_pending_tools(
        self,
        session: AgentSession,
        token: CancellationToken,
        *,
        step: StepContext | None = None,
    ) -> bool:
        execution_step = step or self._captured_step_context(
            session,
            step_id=session.pending_step_id or None,
        )
        if execution_step.session_id != session.session_id or execution_step.turn_id != session.current_turn_id:
            raise RuntimeError("captured step does not belong to the active turn")
        if session.pending_step_id and execution_step.step_id != session.pending_step_id:
            raise RuntimeError("pending tool calls do not belong to the supplied step")
        while session.pending_tool_calls:
            if self.store.pending_steering(session.session_id, session.current_turn_id):
                while session.pending_tool_calls:
                    abandoned = session.pending_tool_calls.pop(0)
                    self._append_tool_result(
                        session,
                        abandoned,
                        ToolResult(False, "Not executed: new user steering arrived; reconsider this action."),
                        failed=True,
                        step=execution_step,
                    )
                self._consume_steering(session)
                break
            if self._cancel_if_requested(session, token):
                return False

            call = session.pending_tool_calls[0]
            if not self._pending_binding_matches(session, execution_step, call):
                self._fail_changed_tool_binding(session, execution_step)
                return False

            try:
                prepared = self.orchestrator.prepare(
                    execution_step,
                    call,
                    legacy_policy=self.policy,
                )
            except ValueError as exc:
                session.pending_tool_calls.pop(0)
                self._append_tool_result(
                    session,
                    call,
                    self._invalid_tool_request_result(session, call, exc),
                    failed=True,
                    step=execution_step,
                )
                continue

            if prepared.decision is PermissionDecision.DENY:
                session.pending_tool_calls.pop(0)
                self._emit_event(
                    session,
                    AgentEventKind.TOOL_DENIED,
                    data={
                        "call_id": call.call_id,
                        "tool": call.name,
                        "source": "permission",
                        "reason": prepared.reason,
                        "permission_mode": execution_step.world_state.permission_mode.value,
                        "step_id": execution_step.step_id,
                    },
                )
                self._append_tool_result(
                    session,
                    call,
                    ToolResult(ok=False, content=f"Tool call blocked by permissions. {prepared.reason}"),
                    failed=True,
                    step=execution_step,
                )
                continue

            # Before any approval is asked for: nobody should be asked to allow a call that will not run.
            refusal = self._repeat_refusal(session, prepared)
            if refusal is not None:
                session.pending_tool_calls.pop(0)
                self._append_tool_result(session, call, refusal, failed=True, step=execution_step)
                continue

            if call.name == "exec":
                from .execution_guidance import tool_call_fingerprint
                fingerprint = tool_call_fingerprint(call)
                if self._failed_commands(session).get(fingerprint, 0) >= 2:
                    session.pending_tool_calls.pop(0)
                    self._append_tool_result(session, call, ToolResult(
                        False, "Not executed: this identical command failed twice. Change the approach or "
                        "report the blocker now. For ZIP files call read_workspace_text on the exact "
                        "attachment path. Repeating this command will stop the turn.",
                        {"failure_kind": "command_retry_blocked", "operation_id": fingerprint,
                         "execution_status": "not_executed", "retry_policy": "do_not_repeat_unchanged"},
                    ), failed=True, step=execution_step)
                    continue

            if prepared.decision is PermissionDecision.APPROVAL:
                session.pending_approval = PendingToolApproval(
                    call_id=call.call_id,
                    tool_name=call.name,
                    arguments=call.arguments,
                    effect=prepared.tool.effect,
                    reason=prepared.reason,
                )
                session.status = AgentStatus.WAITING_APPROVAL
                self._emit_event(
                    session,
                    AgentEventKind.TOOL_APPROVAL_REQUIRED,
                    data={
                        "call_id": call.call_id,
                        "tool": call.name,
                        "arguments": call.arguments,
                        "effect": prepared.tool.effect.value,
                        "reason": prepared.reason,
                        "permission_mode": execution_step.world_state.permission_mode.value,
                        "step_id": execution_step.step_id,
                        **self.orchestrator.approval_options(execution_step, call, prepared.tool),
                    },
                )
                return False

            if self._prepared_supports_parallel(prepared, execution_step):
                batch = self._prepare_parallel_prefix(session, execution_step, prepared)
                if len(batch) > 1:
                    del session.pending_tool_calls[:len(batch)]
                    if not self._execute_parallel_tool_batch(
                        session,
                        batch,
                        token=token,
                        step=execution_step,
                    ):
                        return False
                    continue

            session.pending_tool_calls.pop(0)
            if not self._execute_prepared_tool(session, prepared, token=token, step=execution_step):
                return False

        session.pending_step_id = ""
        self._release_step_context(execution_step)
        return True

    def _consume_tool_call(
        self,
        session: AgentSession,
        call: ToolCall,
        *,
        token: CancellationToken,
        step: StepContext,
        approval_granted: bool,
    ) -> bool:
        if self._cancel_if_requested(session, token):
            return False
        try:
            prepared = self.orchestrator.prepare(step, call, legacy_policy=self.policy)
        except ValueError as exc:
            self._append_tool_result(
                session,
                call,
                self._invalid_tool_request_result(session, call, exc),
                failed=True,
                step=step,
            )
            return True
        if prepared.decision is PermissionDecision.DENY:
            raise RuntimeError("permission-denied tool reached executor")
        if prepared.decision is PermissionDecision.APPROVAL and not approval_granted:
            raise RuntimeError("approval-required tool reached executor without approval")
        return self._execute_prepared_tool(
            session,
            prepared,
            token=token,
            step=step,
            approval_granted=approval_granted,
        )

    def _invalid_tool_request_result(self, session, call, error) -> ToolResult:
        from .execution_guidance import tool_call_fingerprint
        fingerprint = tool_call_fingerprint(call)
        count = 1
        for event in self._lifecycle_events(session.session_id, turn_id=session.current_turn_id):
            data = event.data.get("data", {})
            if isinstance(data, dict) and data.get("invalid_request_fingerprint") == fingerprint:
                count += 1
        repeated = count > 1
        return ToolResult(
            ok=False,
            content=f"Invalid tool request ({call.name}): {error}. This call was not executed. "
                    + ("Do not repeat this unchanged request. Correct it using the advertised schema/tool_search, "
                       "or report the blocker and continue independent work." if repeated else
                       "Choose an advertised tool and correct its arguments."),
            data={"failure_kind": "invalid_tool_request", "execution_status": "not_executed",
                  **getattr(error, "details", {"error_code": "tool_schema_error"}),
                  "invalid_request_fingerprint": fingerprint, "repeat_count": count,
                  "retry_policy": "correct_before_retry" if not repeated else "do_not_repeat_unchanged"},
        )

    def _tool_repeat_metadata(
        self,
        session: AgentSession,
        prepared: PreparedToolCall,
    ) -> tuple[str, int]:
        from .execution_guidance import (
            recent_read_only_repeat_count,
            recent_tool_repeat_count,
            tool_call_fingerprint,
        )

        call_fingerprint = tool_call_fingerprint(prepared.call)
        if prepared.tool.reads_only:
            repeat_count = recent_read_only_repeat_count(
                self._lifecycle_events(session.session_id, turn_id=session.current_turn_id,
                                       kinds=(AgentEventKind.TOOL_STARTED,)),
                turn_id=session.current_turn_id,
                fingerprint=call_fingerprint,
            )
        elif prepared.tool.effect is ToolEffect.SENSITIVE:
            repeat_count = recent_tool_repeat_count(
                self._lifecycle_events(session.session_id, turn_id=session.current_turn_id,
                                       kinds=(AgentEventKind.TOOL_STARTED,)),
                turn_id=session.current_turn_id,
                fingerprint=call_fingerprint,
            )
        else:
            repeat_count = 0
        return call_fingerprint, repeat_count

    def _repeat_refusal(self, session: AgentSession, prepared: PreparedToolCall) -> ToolResult | None:
        """The answer to asking the same lookup a third time: it is not run.

        A warning in the context was not enough: a small local model sent one identical web search eleven times
        running, and replaying that step it repeated in 8 of 8 tries with the warning freshly restated.
        """
        if not prepared.tool.stable_answer:
            return None
        from .execution_guidance import (REPEAT_BOUNDARIES, REPEATS_BEFORE_REFUSAL, earlier_identical_lookups,
                                         tool_call_fingerprint)

        fingerprint = tool_call_fingerprint(prepared.call)
        earlier = earlier_identical_lookups(
            self._lifecycle_events(session.session_id, turn_id=session.current_turn_id,
                                   kinds=(AgentEventKind.TOOL_STARTED, *REPEAT_BOUNDARIES)),
            turn_id=session.current_turn_id, fingerprint=fingerprint)
        if len(earlier) < REPEATS_BEFORE_REFUSAL:
            return None
        recover = ("" if prepared.call.name == "read_durable_tool_result" else
                   f' (read_durable_tool_result with call_id "{earlier[0]}" gives its full text)')
        if prepared.call.name == "web_search" and "://" in str(prepared.call.arguments.get("query") or ""):
            recover += ". To read an address, use web_fetch"
        return ToolResult(
            False,
            f"Not executed: this exact {prepared.call.name} call has already run {len(earlier)} times in this turn "
            "with nothing done in between, so it would only return the same thing again. Do not send it again. "
            f"Use what it already returned{recover}, try something different, or tell the user what is blocking you.",
            {"failure_kind": "repeat_refused", "operation_id": fingerprint, "execution_status": "not_executed",
             "retry_policy": "do_not_repeat_unchanged"},
        )

    def _record_tool_started(
        self,
        session: AgentSession,
        prepared: PreparedToolCall,
        step: StepContext,
        *,
        parallel_batch_id: str = "",
        parallel_index: int = 0,
        parallel_size: int = 1,
    ) -> None:
        call_fingerprint, repeat_count = self._tool_repeat_metadata(session, prepared)
        data: dict[str, object] = {
            "call_id": prepared.call.call_id,
            "tool": prepared.call.name,
            "step_id": step.step_id,
            "effect": prepared.tool.effect.value,
            "call_fingerprint": call_fingerprint,
            "repeat_count": repeat_count,
            **prepared.tool.started_marks(),
        }
        if parallel_batch_id:
            data.update({
                "parallel_batch_id": parallel_batch_id,
                "parallel_index": parallel_index,
                "parallel_size": parallel_size,
            })
        self._emit_event(session, AgentEventKind.TOOL_STARTED, data=data)

    def _run_scratch_dir(self, session_id: str, turn_id: str) -> Path | None:
        """The turn's scratch directory outside the project (created on first write).

        Same location as ``get_run_scratch_dir``.
        """
        session_dir = getattr(self.store, "session_dir", None)
        if not callable(session_dir) or not turn_id:
            return None
        if session_id in getattr(self, "session_scoped_scratch", ()):
            # One task carried over many turns (a project episode loop): files a
            # turn left in scratch are what the next turn continues from.
            return session_dir(session_id) / "run-artifacts" / "session"
        return session_dir(session_id) / "run-artifacts" / turn_id

    def _tool_context(
        self,
        session: AgentSession,
        token: CancellationToken,
        step: StepContext,
        *,
        emit_event,
    ) -> tuple[ToolContext, object, int]:
        tracker = self.diff_trackers.for_turn(session.session_id, session.current_turn_id)
        context = ToolContext(
            session_id=session.session_id,
            turn_id=session.current_turn_id,
            workspace=Path(step.world_state.workspace_dir),
            permission_mode=step.world_state.permission_mode.value,
            is_cancelled=lambda: token.cancelled,
            services={
                "process_store": self.process_store,
                "permission_snapshot": step.permissions,
                "environment_policy": step.environment_policy,
                "session_exec_env": getattr(self, "session_exec_env", None),
                "active_skills": session.active_skills,
                "diff_tracker": tracker,
                "run_scratch_dir": self._run_scratch_dir(session.session_id, session.current_turn_id),
                "visual_feedback": self.visual_feedback,
                "development_verification": self.development_verification,
                "execution_step": step,
                # So a tool that returns long text can size it to what the model will actually be shown.
                "tool_output_token_limit": getattr(step.request_state.context_limits, "tool_output_token_limit", None),
            },
            emit_event=emit_event,
        )
        return context, tracker, tracker.revision

    def _invoke_prepared_tool(
        self,
        session: AgentSession,
        prepared: PreparedToolCall,
        *,
        token: CancellationToken,
        step: StepContext,
        emit_event,
        approval_granted: bool = False,
    ):
        context, tracker, diff_revision_before = self._tool_context(
            session,
            token,
            step,
            emit_event=emit_event,
        )
        # Keep the same execution boundary as the serial runtime. The
        # orchestrator performs final permission enforcement and typed exec
        # sandbox-denial classification; parallelism must not bypass either.
        result = self.orchestrator.execute(
            prepared,
            context,
            approval_granted=approval_granted,
        )
        diff_snapshot = (
            tracker.snapshot(max_chars=self.limits.max_tool_result_chars)
            if tracker.revision != diff_revision_before
            else None
        )
        return result, diff_snapshot

    def _record_diff_snapshot(self, session: AgentSession, snapshot) -> None:
        if snapshot is None:
            return
        self._emit_event(
            session,
            AgentEventKind.TURN_DIFF_UPDATED,
            data={
                "revision": snapshot.revision,
                "paths": list(snapshot.paths),
                "diff": snapshot.diff,
                "truncated": snapshot.truncated,
            },
        )
        self.development_verification.observe(session)

    def _execute_prepared_tool(
        self,
        session: AgentSession,
        prepared: PreparedToolCall,
        *,
        token: CancellationToken,
        step: StepContext,
        approval_granted: bool = False,
    ) -> bool:
        if self._cancel_if_requested(session, token):
            return False
        self._record_tool_started(session, prepared, step)
        result, diff_snapshot = self._invoke_prepared_tool(
            session,
            prepared,
            token=token,
            step=step,
            emit_event=lambda kind, data: self._emit_event(session, kind, data=data),
            approval_granted=approval_granted,
        )
        self._record_diff_snapshot(session, diff_snapshot)
        self._append_tool_result(
            session,
            prepared.call,
            result,
            failed=not result.ok,
            step=step,
        )
        if self._cancel_if_requested(session, token):
            return False
        return True

    def _execute_parallel_tool_batch(
        self,
        session: AgentSession,
        batch: list[PreparedToolCall],
        *,
        token: CancellationToken,
        step: StepContext,
    ) -> bool:
        """Run an explicit parallel-capable prefix and commit history in call order.

        Codex uses concurrently executing futures plus FuturesOrdered for this
        property. Loom mirrors that contract with worker futures and a main-thread
        ordered history commit. Tool lifecycle/process events are drained while
        work is in flight, so the UI can show several genuinely active rows.
        """

        batch_id = f"tool-batch-{uuid.uuid4().hex[:12]}"
        event_queue: queue.SimpleQueue[tuple[AgentEventKind, dict[str, object]]] = queue.SimpleQueue()
        futures: dict[Future, tuple[int, PreparedToolCall]] = {}
        results: dict[int, tuple[PreparedToolCall, ToolResult]] = {}

        for index, prepared in enumerate(batch):
            self._record_tool_started(
                session,
                prepared,
                step,
                parallel_batch_id=batch_id,
                parallel_index=index,
                parallel_size=len(batch),
            )
            future = self._tool_executor.submit(
                self._invoke_prepared_tool,
                session,
                prepared,
                token=token,
                step=step,
                emit_event=lambda kind, data, q=event_queue: q.put((kind, dict(data))),
            )
            futures[future] = (index, prepared)

        pending = set(futures)

        def drain_events() -> None:
            while True:
                try:
                    kind, data = event_queue.get_nowait()
                except queue.Empty:
                    break
                data = dict(data)
                data.setdefault("parallel_batch_id", batch_id)
                self._emit_event(session, kind, data=data)

        while pending:
            done, pending = wait(pending, timeout=0.05, return_when=FIRST_COMPLETED)
            drain_events()
            for future in done:
                index, prepared = futures[future]
                try:
                    result, diff_snapshot = future.result()
                except BaseException as exc:  # defensive: handler errors are normally converted above
                    result = ToolResult(ok=False, content=f"{type(exc).__name__}: {exc}")
                    diff_snapshot = None
                self._record_diff_snapshot(session, diff_snapshot)
                result = self._record_tool_result_event(
                    session,
                    prepared.call,
                    result,
                    failed=not result.ok,
                    parallel_batch_id=batch_id,
                    parallel_index=index,
                    parallel_size=len(batch),
                )
                results[index] = (prepared, result)

        drain_events()

        # Results may finish in any order, but provider history must stay in the
        # exact assistant tool-call order. This is the same determinism property
        # Codex gets from FuturesOrdered.
        for index in range(len(batch)):
            prepared, result = results[index]
            self._append_tool_history(
                session,
                prepared.call,
                result,
                step=step,
            )
        self.store.save(session)

        if self._cancel_if_requested(session, token):
            return False
        return True

    def _model_profile_snapshot(
        self,
        profile_id: str,
        platform: AgentModelPlatform | None = None,
    ) -> dict[str, object] | None:
        registry = getattr(platform or self.platform, "registry", None)
        if registry is None:
            return None
        try:
            profile = registry.get(profile_id)
        except (AttributeError, KeyError, TypeError, ValueError):
            return None
        safe = getattr(profile, "as_safe_dict", None)
        if not callable(safe):
            return None
        payload = safe()
        return dict(payload) if isinstance(payload, dict) else None

    def _build_step_context(
        self,
        session: AgentSession,
        *,
        next_model_step: bool,
        step_id: str | None = None,
    ) -> StepContext:
        model_step = session.model_steps + (1 if next_model_step else 0)
        platform = self.platform_for_session(session.session_id)
        request_state = RequestStateSnapshot.build(
            system_prompt=system_prompt_with_feedback(session.system_prompt, self.progress_feedback),
            project_instructions=self.instruction_loader.load(session.workspace_dir),
            communication_language=infer_user_language(
                session.messages,
                fallback=session.communication_language,
            ),
            model_profile=self._model_profile_snapshot(session.profile_id, platform),
            context_limits=resolve_context_limits(self, session),
        )
        return replace(StepContext.build(
            step_id=step_id or str(uuid.uuid4()),
            session_id=session.session_id,
            turn_id=session.current_turn_id,
            model_step=model_step,
            workspace_dir=session.workspace_dir,
            profile_id=session.profile_id,
            permission_mode=session.permission_mode,
            tool_router=self.tools.router(),
            request_state=request_state,
            reasoning=self.reasoning_for_session(session.session_id),
        ), environment_policy=self.process_store.environment_policy)

    def _capture_step_context(
        self,
        session: AgentSession,
        *,
        next_model_step: bool,
        step_id: str | None = None,
    ) -> StepContext:
        """Capture one complete request world after the runtime MRO has resolved it."""

        step = self._build_step_context(
            session,
            next_model_step=next_model_step,
            step_id=step_id,
        )
        step = selected_step(session, step)
        key = (step.session_id, step.turn_id, step.step_id)
        with self._captured_steps_guard:
            existing = self._captured_steps.get(key)
            if existing is not None and existing is not step:
                raise RuntimeError("step id was already captured with a different execution world")
            self._captured_steps[key] = step
        return step

    def _captured_step_context(
        self,
        session: AgentSession,
        *,
        step_id: str | None = None,
    ) -> StepContext:
        resolved_step_id = str(step_id or session.pending_step_id or "").strip()
        if not resolved_step_id:
            raise RuntimeError("pending tool execution has no captured step id")
        key = (session.session_id, session.current_turn_id, resolved_step_id)
        with self._captured_steps_guard:
            step = self._captured_steps.get(key)
        if step is None:
            raise RuntimeError(
                "captured step context is unavailable; pending action cannot be safely resumed"
            )
        return step

    def _release_step_context(self, step: StepContext) -> None:
        key = (step.session_id, step.turn_id, step.step_id)
        with self._captured_steps_guard:
            if self._captured_steps.get(key) is step:
                self._captured_steps.pop(key, None)

    def _release_turn_steps(self, session: AgentSession) -> None:
        prefix = (session.session_id, session.current_turn_id)
        with self._captured_steps_guard:
            stale = [key for key in self._captured_steps if key[:2] == prefix]
            for key in stale:
                self._captured_steps.pop(key, None)

    def _release_session_steps(self, session_id: str) -> None:
        resolved = str(session_id or "").strip()
        with self._captured_steps_guard:
            stale = [key for key in self._captured_steps if key[0] == resolved]
            for key in stale:
                self._captured_steps.pop(key, None)

    def _model_system_prompt(self, session: AgentSession, step: StepContext) -> str:
        capability_contract = self.orchestrator.capability_contract(
            step,
            legacy_policy=self.policy,
        )
        base_prompt = (
            step.request_state.system_prompt
            if step.request_state.captured
            else system_prompt_with_feedback(session.system_prompt, self.progress_feedback)
        )
        prompt = f"{base_prompt}\n\n{capability_contract}"
        if _STEERING_PROMPT_MARKER not in prompt:
            prompt = f"{prompt}\n\n{_STEERING_PROMPT}"
        # Suggestions are exceptional. Ordinary conversation must never get an
        # invented child task simply because the feature exists.
        return prompt + (
            "\n\nLoom can optionally show child-task suggestions, but DO NOT propose "
            "one by default. Never suggest a child task for greetings, questions, explanations, "
            "completed work, trivial follow-ups, or without a concrete unresolved deliverable. "
            "Only when you identify a clearly independent, genuinely useful unfinished task "
            "with concrete verification criteria may you add ONE fenced loom-task JSON block "
            "at the very end of the final answer. Its keys MUST be: "
            "actionable=true, title (max 55 chars), summary (max 220 chars), "
            "prompt (self-contained instructions), and acceptanceCriteria (2-5 specific "
            "verifiable outcomes). Do not offer a suggestion merely to advertise the feature, "
            "and NEVER copy your whole answer into the task. Usually output no loom-task block. "
            "A suggestion never starts a task without an explicit user click."
        )

    def _append_tool_history(
        self,
        session: AgentSession,
        call: ToolCall,
        result: ToolResult,
        *,
        step: StepContext | None = None,
    ) -> None:
        self.visual_feedback.adopt(session, call, result)
        # Use the same immutable model limits that governed the tool call whenever
        # possible. Durable lifecycle events keep the exact result; only active
        # model history gets the bounded projection.
        context_limits = (
            step.request_state.context_limits
            if step is not None and step.request_state.context_limits is not None
            else resolve_context_limits(self, session)
        )
        if call.name == "exec" and not result.ok and result.data.get("execution_status") != "not_executed":
            hint = "Check the error and change the failing command before retrying."
            if ".zip" in str(call.arguments.get("argv", "")).lower():
                hint += " For ZIP inspection use read_workspace_text with the exact staged path."
            result = replace(result, content=hint + "\n" + result.content)
        model_payload = result.model_payload(
            max_tokens=context_limits.tool_output_token_limit,
            call_id=call.call_id,
        )
        session.messages.append(
            AIMessage(
                role=MessageRole.TOOL,
                content=model_payload,
                name=call.name,
                tool_call_id=call.call_id,
            )
        )

    def _record_tool_result_event(
        self,
        session: AgentSession,
        call: ToolCall,
        result: ToolResult,
        *,
        failed: bool,
        parallel_batch_id: str = "",
        parallel_index: int = 0,
        parallel_size: int = 1,
    ) -> ToolResult:
        """Record a tool result; returns it as the model must see it (a redefined check says so)."""
        assessment = result.data.get("verification") if call.name in {"exec", "browser_run_check"} else None
        spec = call.arguments.get("verification") if call.name in {"exec", "browser_run_check"} else None
        if assessment is None and isinstance(spec, dict) and spec.get("case_id") and not result.ok:
            assessment = {"case_id": spec["case_id"], "expectation": str(spec.get("expectation", ""))[:2000],
                          "verdict": "blocked", "assessment_source": "runtime_command_failure",
                          "observed": result.content[:2000]}
        if isinstance(assessment, dict) and spec:
            import hashlib
            definition = assessment.get("recipe_fingerprint") or hashlib.sha256(json.dumps(
                {"argv": call.arguments.get("argv"), "verification": spec}, sort_keys=True).encode()).hexdigest()
            previous = next((e.data for e in self._lifecycle_events(session.session_id,
                turn_id=session.current_turn_id, kinds=(AgentEventKind.CHECK_RECORDED,))
                if e.data.get("case_id") == assessment.get("case_id") and e.data.get("definition_fingerprint")), {})
            changed_definition = bool(previous.get("definition_fingerprint") and previous["definition_fingerprint"] != definition)
            assessment = {**assessment, "definition_fingerprint": definition, "definition_changed": changed_definition,
                          "acceptance_evidence": assessment.get("acceptance_evidence", False) and not changed_definition}
            if changed_definition and assessment.get("verdict") == "passed":
                # Say so now, not after the whole review: a real reviewer spent 700k tokens
                # finishing a review that was then rejected for exactly this.
                result = ToolResult(result.ok, result.content + (
                    f"\nNot acceptance evidence: this check for {assessment.get('case_id')} differs from the one "
                    "recorded earlier in this turn (a check changed until it passes never counts in the same turn). "
                    "Cite the earlier definition if it was right; otherwise end this turn reporting that more "
                    "checking is needed, and run this corrected check first in the next turn."), result.data)
        annotator = getattr(self, "tool_result_annotator", None)
        if annotator is not None and not failed:
            result = annotator(self, session, call, result)
        data: dict[str, object] = {
            "call_id": call.call_id,
            "tool": call.name,
            "ok": result.ok,
            "content": result.content,
            "data": result.data,
        }
        if parallel_batch_id:
            data.update({
                "parallel_batch_id": parallel_batch_id,
                "parallel_index": parallel_index,
                "parallel_size": parallel_size,
            })
        self._emit_event(
            session,
            AgentEventKind.TOOL_FAILED if failed else AgentEventKind.TOOL_COMPLETED,
            data=data,
        )
        recorded = time.perf_counter()
        self.development_verification.observe(session)
        self.development_verification.observed(session, call, result)
        self.development_verification._spent(session.session_id, "result_bookkeeping_ms", recorded)
        if isinstance(assessment, dict) and spec:
            from .evidence import resolve_evidence
            context = ToolContext(session.session_id, session.current_turn_id, Path(session.workspace_dir))
            refs = [{"call_id": call.call_id}]
            facts, invalid = resolve_evidence(self.store, context, refs)
            if not invalid:
                self._emit_event(session, AgentEventKind.CHECK_RECORDED,
                                 data={**assessment, "evidence_refs": refs, "evidence_facts": facts})
        return result

    def _append_tool_result(
        self,
        session: AgentSession,
        call: ToolCall,
        result: ToolResult,
        *,
        failed: bool,
        step: StepContext | None = None,
    ) -> None:
        result = self._record_tool_result_event(session, call, result, failed=failed)
        self._append_tool_history(session, call, result, step=step)

    def _limit(self, session: AgentSession, reason: str, kind: str = "other") -> AgentRunResult:
        """End the turn at a limit. ``kind`` lets a caller act on which limit without
        parsing ``reason``: model_steps, tool_calls, no_progress, context, admission."""
        session.status = AgentStatus.LIMIT_REACHED
        session.error = reason
        session.pending_approval = None
        session.pending_tool_calls.clear()
        session.pending_step_id = ""
        self._release_turn_steps(session)
        self._emit_event(session, AgentEventKind.LIMIT_REACHED, data={
            "reason": reason, "limit": kind, "text": session.final_text,
            "verification": self._verification_summary(session),
            "development_verification": self.development_verification.summary(session),
        })
        return self._result(session)

    def _cancel_if_requested(self, session: AgentSession, token: CancellationToken) -> bool:
        token.wait_if_paused()
        if not token.cancelled:
            return False
        if session.status is AgentStatus.CANCELLED:
            return True
        session.status = AgentStatus.CANCELLED
        session.pending_approval = None
        session.pending_tool_calls.clear()
        session.pending_step_id = ""
        self._release_turn_steps(session)
        session.error = "cancelled by user"
        from .history import repair_tool_history
        session.messages = list(repair_tool_history(session.messages, max_tool_result_chars=self.limits.max_tool_result_chars).messages)
        self._emit_event(session, AgentEventKind.TURN_CANCELLED, data={})
        return True

    def _project_event_payload(self, session, kind, data):
        return dict(data)

    def _on_model_requested(self, session, event):
        pass

    def _on_model_response(self, session, event):
        self.development_verification.confirm_delivery(session)
        self._idle_observed_tokens[session.session_id] = int(event.data.get("usage", {}).get("input_tokens") or 0)

    def _on_turn_finished(self, session, event):
        self.visual_feedback.clear(session.session_id)
        self.development_verification._pending_deliveries.pop(session.session_id, None)
        observed = self._idle_observed_tokens.pop(session.session_id, 0)
        try:
            self.idle_compaction.schedule(session, observed)
        except Exception:
            # Optional idle work cannot turn a durably completed task into a
            # failure after its final answer has already been delivered.
            import logging
            logging.getLogger(__name__).warning("Could not schedule idle context summary", exc_info=True)

    def _verification_summary(self, session):
        from .verification import verification_summary
        return verification_summary(
            self._lifecycle_events(session.session_id, turn_id=session.current_turn_id,
                                   kinds=(AgentEventKind.CHECK_RECORDED,)),
            ToolContext(session.session_id, session.current_turn_id, Path(session.workspace_dir)))

    def _on_turn_activated(self, session_id, token):
        self.idle_compaction.cancel()
        session = self.store.load(session_id)
        self._emit_event(session, AgentEventKind.TURN_PHASE_CHANGED, data={"phase": "preparing"})
        self.development_verification.begin(session)

    def _on_turn_deactivated(self, session_id, token):
        pass

    def _emit_event(self, session, kind, *, data):
        """Commit an event and explicitly dispatch its runtime lifecycle."""
        payload = self._project_event_payload(session, kind, data)
        created_at = utc_now()
        # Keep diagnostics off the model/tool hot path. A single terminal
        # aggregation preserves the useful latency breakdown without rereading
        # a long events.jsonl before every action.
        if kind in {
            AgentEventKind.TURN_COMPLETED,
            AgentEventKind.TURN_FAILED,
            AgentEventKind.TURN_CANCELLED,
            AgentEventKind.TURN_INTERRUPTED,
            AgentEventKind.LIMIT_REACHED,
        }:
            from .turn_timing import turn_timing_metadata

            timing = turn_timing_metadata(
                self._lifecycle_events(session.session_id, turn_id=session.current_turn_id),
                turn_id=session.current_turn_id,
                kind=kind,
                now=created_at,
            )
            for key, value in timing.items():
                payload.setdefault(key, value)
        event = self._record(session, kind, data=payload)
        if kind is AgentEventKind.MODEL_REQUESTED:
            self._on_model_requested(session, event)
        elif kind is AgentEventKind.MODEL_RESPONSE:
            self._on_model_response(session, event)
        elif kind in {
            AgentEventKind.TURN_COMPLETED, AgentEventKind.TURN_FAILED,
            AgentEventKind.TURN_CANCELLED, AgentEventKind.TURN_INTERRUPTED,
            AgentEventKind.LIMIT_REACHED,
        }:
            self._on_turn_finished(session, event)
        return event

    def _record(
        self,
        session: AgentSession,
        kind: AgentEventKind,
        *,
        data: dict[str, object],
    ) -> AgentEvent:
        created_at = utc_now()
        payload = dict(data)
        json.dumps(payload, ensure_ascii=False)
        event = AgentEvent(
            event_id=str(uuid.uuid4()),
            session_id=session.session_id,
            turn_id=session.current_turn_id,
            kind=kind,
            created_at=created_at,
            data=payload,
        )
        self.store.commit_event(session, event)
        for listener in tuple(self._listeners):
            try:
                listener(event)
            except Exception:
                continue
        return event

    def _result(self, session: AgentSession) -> AgentRunResult:
        return AgentRunResult(
            session_id=session.session_id,
            turn_id=session.current_turn_id,
            status=session.status,
            final_text=session.final_text,
            pending_approval=session.pending_approval,
            usage=session.usage,
            error=session.error,
        )

    def _session_lock(self, session_id: str) -> ExecutionLease:
        key = str(session_id or "").strip()
        with self._session_locks_guard:
            if key not in self._session_locks:
                self._session_locks[key] = ExecutionLease(self.store.session_dir(key))
            return self._session_locks[key]

    def _activate(self, session_id: str) -> CancellationToken:
        token = CancellationToken()
        with self._active_tokens_guard:
            if session_id in self._active_tokens:
                raise RuntimeError("agent session already has an active turn")
            self._active_tokens[session_id] = token
            self._turn_lifecycle_tokens[session_id] = token
        try:
            self._on_turn_activated(session_id, token)
        except BaseException:
            self._deactivate(session_id, token)
            raise
        return token

    def _deactivate(self, session_id: str, token: CancellationToken) -> None:
        removed = False
        with self._active_tokens_guard:
            if self._active_tokens.get(session_id) is token:
                self._active_tokens.pop(session_id, None)
            if self._turn_lifecycle_tokens.get(session_id) is token:
                self._turn_lifecycle_tokens.pop(session_id, None)
                removed = True
        if removed:
            self._on_turn_deactivated(session_id, token)

    def resume_steered_turn(self: Any, session_id: str, turn_id: str):
        """Continue an approval-superseded turn through the normal durable layers."""

        resolved_session_id = str(session_id or "").strip()
        resolved_turn_id = str(turn_id or "").strip()
        lock = self._session_lock(resolved_session_id)
        with lock:
            session = self.store.load(resolved_session_id)
            if session.current_turn_id != resolved_turn_id:
                raise ValueError("turn_id does not match the steered turn")
            if session.status is not AgentStatus.RUNNING:
                return self._result(session)
            if session.pending_approval is not None or session.pending_tool_calls:
                raise RuntimeError("steered turn still owns unresolved tool actions")
            with self._active_tokens_guard:
                existing = self._active_tokens.get(resolved_session_id)
                if existing is not None and not existing.cancelled:
                    return self._result(session)
            token = self._activate(resolved_session_id)
            try:
                result = self._drive(session, token)
            finally:
                self._deactivate(resolved_session_id, token)

        return result

    def _before_turn_completed(self, session: AgentSession) -> None:
        """Lifecycle boundary invoked before a terminal result becomes observable."""


def _add_usage(left: ModelUsage, right: ModelUsage) -> ModelUsage:
    return ModelUsage(
        input_tokens=left.input_tokens + right.input_tokens,
        output_tokens=left.output_tokens + right.output_tokens,
        total_tokens=left.total_tokens + right.total_tokens,
        cached_input_tokens=left.cached_input_tokens + right.cached_input_tokens,
    )


__all__ = [
    "AgentModelPlatform",
    "AgentRuntime",
    "CancellationToken",
    "DEFAULT_AGENT_SYSTEM_PROMPT",
]
