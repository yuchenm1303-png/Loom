from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from typing import Any

import httpx

from . import local_server
from .contracts import (
    AIMessage,
    ChatRequest,
    ImagePart,
    ModelResponse,
    ModelUsage,
    StreamEvent,
    StreamEventKind,
    StructuredOutputMode,
    StructuredRequest,
    TextPart,
    ToolCall,
)
from .errors import AIEmptyResponseError, AIResponseError, AITransportError, AIQuotaExceeded
from .profiles import ModelProfile
from .provider_catalog import ProviderAdapter, ProviderConnection
from .reasoning import ReasoningKind
from .tool_declarations import chat_completions_tool
from .tool_protocol import parse_tool_call, validate_unique_calls, chat_tool_fragments
from .tool_policy import exposes_tools, tool_choice_payload


_RETRYABLE_ERROR_FRAGMENTS = (
    "temporarily unavailable",
    "service unavailable",
    "upstream request failed",
    "gateway timeout",
    "bad gateway",
    "rate limit",
    "too many requests",
    "timeout",
)

# A dead connection says nothing about whether the request was acceptable: the
# provider never produced a response, so nothing was committed and resending is
# always safe. These must be recognised by type. Matching their text against the
# fragments above is what let ``RemoteProtocolError: peer closed connection
# without sending complete message body`` -- the most ordinary way a long SSE
# response dies -- be classified as permanent, so a single network blip killed a
# whole turn while the retry budget above went untouched.
_RETRYABLE_TRANSPORT_ERRORS: tuple[type[BaseException], ...] = (
    httpx.TransportError,
    ConnectionError,
    TimeoutError,
)
# Two transport failures are not transient: a base_url Loom cannot speak, and a
# request Loom itself malformed. Both fail identically however often they are
# resent, so retrying only delays the real error.
_PERMANENT_TRANSPORT_ERRORS: tuple[type[BaseException], ...] = (
    httpx.UnsupportedProtocol,
    httpx.LocalProtocolError,
)


def _message_payload(
    message: AIMessage,
    *,
    include_auto_image_detail: bool = True,
    replay_empty_reasoning: bool = False,
) -> dict[str, Any]:
    payload: dict[str, Any] = {"role": message.role.value}
    if isinstance(message.content, str):
        payload["content"] = message.content
    else:
        content: list[dict[str, Any]] = []
        for part in message.content:
            if isinstance(part, TextPart):
                content.append({"type": "text", "text": part.text})
            elif isinstance(part, ImagePart):
                image_url: dict[str, str] = {"url": part.image_url}
                # ``detail`` is optional in the OpenAI wire format. Compatible
                # providers do not consistently accept OpenAI's ``auto`` enum,
                # so omit only that default while preserving explicit low/high.
                if part.detail != "auto" or include_auto_image_detail:
                    image_url["detail"] = part.detail
                content.append(
                    {
                        "type": "image_url",
                        "image_url": image_url,
                    }
                )
            else:  # pragma: no cover - contracts reject unsupported parts
                raise TypeError("unsupported message content part")
        payload["content"] = content
    # Loom uses message.name to identify transient context and tool results
    # internally. Chat Completions does not need that label on the wire, and
    # several compatible endpoints reject it even for system/user messages.
    if message.tool_call_id:
        payload["tool_call_id"] = message.tool_call_id
    if message.reasoning or (replay_empty_reasoning and message.role.value == "assistant" and message.tool_calls):
        # Thinking-mode providers reject a replayed assistant turn whose own
        # reasoning is missing. Only ever populated from what this provider
        # itself returned, so a provider that never emits it never receives it.
        payload["reasoning_content"] = message.reasoning
    if message.tool_calls:
        payload["tool_calls"] = [
            {
                "id": call.call_id,
                "type": "function",
                "function": {
                    "name": call.name,
                    "arguments": json.dumps(
                        call.arguments,
                        ensure_ascii=False,
                        separators=(",", ":"),
                    ),
                },
            }
            for call in message.tool_calls
        ]
    return payload


def _tool_payload(tool: Any) -> dict[str, Any]:
    return chat_completions_tool(tool)


def _usage_from(response: Any) -> ModelUsage:
    usage = getattr(response, "usage", None)
    if usage is None:
        return ModelUsage()
    input_tokens = int(
        getattr(usage, "prompt_tokens", None)
        or getattr(usage, "input_tokens", None)
        or 0
    )
    output_tokens = int(
        getattr(usage, "completion_tokens", None)
        or getattr(usage, "output_tokens", None)
        or 0
    )
    total_tokens = int(getattr(usage, "total_tokens", None) or input_tokens + output_tokens)
    details = (getattr(usage, "prompt_tokens_details", None)
               or getattr(usage, "input_tokens_details", None))
    cached_input_tokens = max(0, int(getattr(details, "cached_tokens", 0) or 0))
    return ModelUsage(
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        total_tokens=total_tokens,
        cached_input_tokens=cached_input_tokens,
    )


def _parse_tool_calls(message: Any, *, finish_reason: str = "") -> tuple[ToolCall, ...]:
    parsed: list[ToolCall] = []
    for raw_call in chat_tool_fragments(message, legacy_id="legacy_" + uuid.uuid4().hex):
        function = getattr(raw_call, "function", None)
        call_id = str(getattr(raw_call, "id", "") or "").strip()
        name = str(getattr(function, "name", "") or "").strip()
        raw_arguments = str(getattr(function, "arguments", "") or "").strip()
        parsed.append(parse_tool_call(call_id, name, raw_arguments, finish_reason=finish_reason))

    return validate_unique_calls(parsed)


def _provider_status_code(exc: BaseException) -> int | None:
    for name in ("status_code", "status"):
        value = getattr(exc, name, None)
        if isinstance(value, int):
            return value
    response = getattr(exc, "response", None)
    for name in ("status_code", "status"):
        value = getattr(response, name, None)
        if isinstance(value, int):
            return value
    return None


def _transport_failure(exc: BaseException) -> bool:
    """True when the connection failed, rather than the provider rejecting the request.

    Provider SDKs re-raise the underlying httpx failure wrapped in a type of
    their own (``openai`` raises ``APIConnectionError`` *from* it), so the
    explicit cause chain is part of the evidence. ``__context__`` is not: an
    unrelated exception that merely happened to be in flight says nothing about
    this one.
    """
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, _PERMANENT_TRANSPORT_ERRORS):
            return False
        if isinstance(current, _RETRYABLE_TRANSPORT_ERRORS):
            return True
        current = current.__cause__
    return False


def _retryable_provider_error(exc: BaseException) -> bool:
    status = _provider_status_code(exc)
    if status is not None:
        # A concrete provider status takes precedence over incidental wording
        # (for example an authentication error mentioning a "timeout").
        return status in {408, 409, 425, 429} or status >= 500
    if _transport_failure(exc):
        return True
    message = str(exc).casefold()
    return any(fragment in message for fragment in _RETRYABLE_ERROR_FRAGMENTS)


def _quota_exhausted(exc: BaseException) -> bool:
    body = getattr(exc, "body", None)
    if not isinstance(body, dict):
        return False
    error = body.get("error", body)
    if not isinstance(error, dict):
        return False
    if error.get("code") == "insufficient_quota" or error.get("type") == "insufficient_quota":
        return True
    # MiniMax's captured 2026-10-05 Token Plan response uses rate_limit_error
    # for both throttling and quota. Only its business code (2056) distinguishes it.
    return error.get("type") == "rate_limit_error" and "(2056)" in str(error.get("message", ""))


class OpenAIChatBackend:
    """Unified Chat Completions runtime for OpenAI and OpenAI-compatible endpoints."""

    def __init__(
        self,
        *,
        connection: ProviderConnection,
        profile: ModelProfile,
        api_key: str,
        client: Any | None = None,
        request_timeout_seconds: float = 120.0,
    ) -> None:
        if connection.provider_id != profile.provider:
            raise ValueError("provider connection/profile mismatch")
        if connection.adapter not in {
            ProviderAdapter.OPENAI,
            ProviderAdapter.OPENAI_COMPATIBLE,
        }:
            raise ValueError(f"unsupported OpenAI runtime adapter: {connection.adapter.value}")
        api_key = str(api_key or "").strip()
        if not api_key:
            raise ValueError("api_key must not be empty")
        timeout = max(float(request_timeout_seconds), profile.stream_idle_timeout_seconds)
        if not 10.0 <= timeout <= 600.0:
            raise ValueError("request_timeout_seconds must be within 10..600")
        # Whether the client is the SDK's own: only then is a request body worth sending around the SDK's typed
        # transform (see _create). A client handed in (a test double) keeps seeing the keyword arguments as built.
        self._sdk_client = client is None
        if client is None:
            try:
                from openai import OpenAI
            except ImportError as exc:  # pragma: no cover
                raise RuntimeError("openai Python SDK is required") from exc
            kwargs: dict[str, Any] = {
                "api_key": api_key,
                "timeout": timeout,
                "max_retries": 0,
            }
            if connection.adapter is ProviderAdapter.OPENAI_COMPATIBLE:
                kwargs["base_url"] = connection.base_url
            client = OpenAI(**kwargs)
        self.connection = connection
        self.profile = profile
        self.client = client
        self.request_timeout_seconds = timeout

    @property
    def name(self) -> str:
        return f"{self.connection.adapter.value}-chat"

    def _request_kwargs(self, request: ChatRequest) -> dict[str, Any]:
        # A thinking tool step can legitimately emit no reasoning tokens. Its
        # empty field still belongs in the replay contract; absence is rejected
        # by strict providers. Scope this to compatible thinking conversations,
        # leaving native OpenAI and ordinary non-thinking requests unchanged.
        replay_empty_reasoning = self.connection.adapter is ProviderAdapter.OPENAI_COMPATIBLE and (
            any(message.reasoning for message in request.messages)
            or (request.reasoning is not None and request.reasoning.kind in {ReasoningKind.MINIMAX_THINKING, ReasoningKind.OPENAI_EFFORT}
                and request.reasoning.value not in {"disabled", "none"})
        )
        kwargs: dict[str, Any] = {
            "model": self.profile.model,
            "messages": [
                _message_payload(
                    message,
                    include_auto_image_detail=(
                        self.connection.adapter is ProviderAdapter.OPENAI
                    ),
                    replay_empty_reasoning=replay_empty_reasoning,
                )
                for message in request.messages
            ],
            "timeout": self.request_timeout_seconds,
        }
        if exposes_tools(request):
            kwargs["tools"] = [_tool_payload(tool) for tool in request.tools]
            kwargs["tool_choice"] = tool_choice_payload(request)
            # OpenAI's native Chat Completions contract has an explicit
            # parallel_tool_calls switch. Keep it off the generic compatible
            # wire: many third-party OpenAI-shaped servers reject unknown
            # parameters even though Loom can still execute multiple returned
            # tool calls concurrently.
            if (
                request.parallel_tool_calls is not None
                and self.connection.adapter is ProviderAdapter.OPENAI
            ):
                kwargs["parallel_tool_calls"] = request.parallel_tool_calls
        if request.temperature is not None:
            kwargs["temperature"] = request.temperature
        if request.max_output_tokens is not None:
            kwargs["max_tokens"] = request.max_output_tokens
        if request.reasoning is not None:
            extra_body: dict[str, Any] = {}
            if request.reasoning.kind is ReasoningKind.MINIMAX_THINKING:
                extra_body["thinking"] = {"type": request.reasoning.value}
            elif request.reasoning.kind is ReasoningKind.OPENAI_EFFORT:
                # ``extra_body`` keeps this compatible with OpenAI SDK versions
                # that predate newer effort enum values while still emitting the
                # canonical top-level reasoning_effort field on the wire.
                extra_body["reasoning_effort"] = request.reasoning.value
            kwargs["extra_body"] = extra_body
        return kwargs

    def _wire_kwargs(self, kwargs: dict[str, Any]) -> dict[str, Any]:
        """The same request, with the messages handed to the SDK as extra body instead of as an argument.

        ``create(messages=...)`` walks every message through the SDK's typed-dict transform before the body is
        encoded: 145 ms for 930 short messages and about 300 ms for a real long conversation, on every step, linear in
        the length of the conversation. Loom builds the messages as the plain dicts the wire wants, so the transform
        changes nothing in them; ``extra_body`` is merged into the body untouched, replacing the empty list that
        stands in for them, at the same position (the body is byte-for-byte the one the transform produced).
        """
        if not self._sdk_client or not kwargs.get("messages"):
            return kwargs
        wire = dict(kwargs)
        extra = dict(wire.get("extra_body") or {})
        extra["messages"] = wire["messages"]
        wire["messages"] = []
        wire["extra_body"] = extra
        return wire

    def _create(self, kwargs: dict[str, Any]) -> Any:
        # TurnRunner owns retry budgets and emits one durable event per attempt.
        if self._sdk_client and self.connection.adapter is ProviderAdapter.OPENAI_COMPATIBLE:
            local_server.ensure(self.connection.base_url)
        try:
            return self.client.chat.completions.create(**self._wire_kwargs(kwargs))
        except Exception as exc:
            if _quota_exhausted(exc):
                raise AIQuotaExceeded(status_code=_provider_status_code(exc)) from exc
            headers = getattr(getattr(exc, "response", None), "headers", {})
            try:
                retry_after = max(0.0, float(headers.get("Retry-After", "0")))
            except (ValueError, TypeError):
                from email.utils import parsedate_to_datetime
                from datetime import datetime, timezone
                try:
                    retry_after = max(0.0, (parsedate_to_datetime(headers.get("Retry-After")) - datetime.now(timezone.utc)).total_seconds())
                except (ValueError, TypeError, OverflowError):
                    retry_after = 0.0
            raise AITransportError(
                f"AI request failed via provider {self.connection.provider_id!r}: {type(exc).__name__}: {exc}",
                retryable=_retryable_provider_error(exc), status_code=_provider_status_code(exc),
                retry_after_seconds=retry_after,
            ) from exc

    def complete(self, request: ChatRequest) -> ModelResponse:
        if not isinstance(request, ChatRequest):
            raise TypeError("request must be ChatRequest")
        response = self._create(self._request_kwargs(request))
        choices = getattr(response, "choices", None) or ()
        if not choices:
            raise AIResponseError("AI response contained no choices")
        choice = choices[0]
        message = getattr(choice, "message", None)
        if message is None:
            raise AIResponseError("AI response choice contained no message")
        text = str(getattr(message, "content", "") or "")
        tool_calls = _parse_tool_calls(message, finish_reason=str(getattr(choice, "finish_reason", "") or ""))
        reasoning = getattr(message, "reasoning_content", None)
        if not text and not tool_calls and getattr(message, "end_turn", None) is not False:
            usage = _usage_from(response)
            raise AIEmptyResponseError(
                "AI response completed without public text or tool calls",
                finish_reason=str(getattr(choice, "finish_reason", "") or ""),
                response_id=str(getattr(response, "id", "") or ""),
                reasoning_char_count=len(str(reasoning)) if reasoning is not None else 0,
                input_tokens=usage.input_tokens,
                output_tokens=usage.output_tokens,
                total_tokens=usage.total_tokens,
                cached_input_tokens=usage.cached_input_tokens,
            )
        return ModelResponse(
            text=text,
            tool_calls=tool_calls,
            usage=_usage_from(response),
            finish_reason=str(getattr(choice, "finish_reason", "") or ""),
            response_id=str(getattr(response, "id", "") or ""),
            reasoning=str(reasoning or ""),
            phase=getattr(message, "phase", None),
            end_turn=getattr(message, "end_turn", None),
            visible_reasoning=(
                str(reasoning or "")
                if self.connection.adapter is ProviderAdapter.OPENAI_COMPATIBLE
                else ""
            ),
        )

    def _effective_structured_mode(self, requested: StructuredOutputMode) -> StructuredOutputMode:
        if requested is not StructuredOutputMode.AUTO:
            return requested
        if self.connection.adapter is ProviderAdapter.OPENAI:
            return StructuredOutputMode.JSON_SCHEMA
        return StructuredOutputMode.JSON_OBJECT

    def complete_structured(self, request: StructuredRequest) -> dict[str, Any]:
        if not isinstance(request, StructuredRequest):
            raise TypeError("request must be StructuredRequest")
        kwargs = self._request_kwargs(request.chat)
        mode = self._effective_structured_mode(request.mode)
        if mode is StructuredOutputMode.JSON_SCHEMA:
            kwargs["response_format"] = {
                "type": "json_schema",
                "json_schema": {
                    "name": request.schema_name,
                    "strict": True,
                    "schema": request.json_schema,
                },
            }
        else:
            schema_instruction = (
                "Return exactly one JSON object matching this JSON Schema. Do not emit markdown.\n"
                + json.dumps(request.json_schema, ensure_ascii=False, separators=(",", ":"))
            )
            kwargs["messages"] = [
                {"role": "system", "content": schema_instruction},
                *kwargs["messages"],
            ]
            if mode is StructuredOutputMode.JSON_OBJECT:
                kwargs["response_format"] = {"type": "json_object"}
            elif mode is not StructuredOutputMode.PROMPT_ONLY:
                raise ValueError(f"unsupported structured output mode: {mode.value}")

        response = self._create(kwargs)
        choices = getattr(response, "choices", None) or ()
        if not choices:
            raise AIResponseError("structured AI response contained no choices")
        message = getattr(choices[0], "message", None)
        text = str(getattr(message, "content", "") or "").strip() if message is not None else ""
        if not text:
            raise AIResponseError("structured AI response contained empty content")
        try:
            payload = json.loads(text)
        except json.JSONDecodeError as exc:
            raise AIResponseError("structured AI response was not valid JSON") from exc
        if not isinstance(payload, dict):
            raise AIResponseError("structured AI response top level must be a JSON object")
        return payload

    def stream(self, request: ChatRequest) -> Iterator[StreamEvent]:
        if not isinstance(request, ChatRequest):
            raise TypeError("request must be ChatRequest")
        kwargs = self._request_kwargs(request)
        kwargs["stream"] = True
        stream = self._create(kwargs)
        legacy_id = "legacy_" + uuid.uuid4().hex
        try:
            for chunk in stream:
                choices = getattr(chunk, "choices", None) or ()
                if not choices:
                    continue
                choice = choices[0]
                delta = getattr(choice, "delta", None)
                if delta is not None:
                    text = str(getattr(delta, "content", "") or "")
                    if text:
                        yield StreamEvent(kind=StreamEventKind.TEXT_DELTA, text_delta=text)
                    for raw_call in chat_tool_fragments(delta, legacy_id=legacy_id):
                        function = getattr(raw_call, "function", None)
                        yield StreamEvent(
                            kind=StreamEventKind.TOOL_CALL_DELTA,
                            tool_call_index=(
                                int(getattr(raw_call, "index"))
                                if getattr(raw_call, "index", None) is not None
                                else None
                            ),
                            tool_call_id=str(getattr(raw_call, "id", "") or ""),
                            tool_name=str(getattr(function, "name", "") or ""),
                            arguments_delta=str(getattr(function, "arguments", "") or ""),
                        )
                finish_reason = str(getattr(choice, "finish_reason", "") or "")
                if finish_reason:
                    yield StreamEvent(
                        kind=StreamEventKind.COMPLETED,
                        finish_reason=finish_reason,
                    )
        except (AITransportError, AIResponseError):
            raise
        except Exception as exc:
            raise AITransportError(
                f"AI stream failed via provider {self.connection.provider_id!r}: "
                f"{type(exc).__name__}: {exc}",
                retryable=_retryable_provider_error(exc),
                status_code=_provider_status_code(exc),
            ) from exc


__all__ = ["OpenAIChatBackend"]
