"""Deterministic recovery accounting. Model prose never resets a failure budget."""
from __future__ import annotations


def failed_commands(events):
    """Count actual command failures, excluding denials and synthetic tool receipts."""
    started = {}
    failures = {}
    for event in events:
        kind = getattr(event.kind, "value", event.kind)
        tool = event.data.get("tool")
        if kind in ("user_message", "turn_diff_updated") or (kind == "tool_completed" and tool == "exec"):
            failures.clear()
        if tool != "exec":
            continue
        key = event.data.get("call_id")
        if kind == "tool_started":
            started[key] = event.data.get("call_fingerprint")
        elif kind == "tool_failed":
            fingerprint = started.pop(key, None)
            if fingerprint:
                failures[fingerprint] = failures.get(fingerprint, 0) + 1
    return failures


#: Refused repeats in a row, with no call that ran in between, after which the turn is stopped.
REFUSALS_BEFORE_STOP = 3


def unresolved_operation_loop(events) -> str | None:
    failures: dict[str, int] = {}
    thresholds: dict[str, int] = {}
    refused = 0
    for event in events:
        kind = getattr(event.kind, "value", event.kind)
        if kind == "tool_failed" and (event.data.get("data") or {}).get("failure_kind") == "repeat_refused":
            refused += 1
            continue
        if kind in ("tool_completed", "tool_failed", "turn_diff_updated", "user_message"):
            refused = 0
        if kind in ("turn_diff_updated", "user_message"):
            failures.clear()
        elif kind == "tool_completed" and event.data.get("tool") == "exec":
            failures = {key: count for key, count in failures.items() if not key.startswith("command:")}
        elif kind == "tool_completed" and str(event.data.get("tool", "")).startswith("browser_"):
            data = event.data.get("data") or {}
            if event.data.get("tool") == "browser_state" and data.get("effect") == "unchanged":
                key = "unchanged:" + str(data.get("browser_id") or "browser")
                failures[key] = failures.get(key, 0) + 1
                thresholds[key] = 3
            else:
                failures.clear()
        elif kind == "tool_failed":
            data = event.data.get("data") or {}
            operation = data.get("operation_id")
            threshold = 2
            if data.get("failure_kind") == "command_retry_blocked" and operation:
                operation = "command:" + str(operation)
            elif data.get("invalid_request_fingerprint"):
                operation = "schema:" + str(data["invalid_request_fingerprint"])
                threshold = 3
            elif data.get("failure_kind") != "browser_operation_unresolved" or not operation:
                continue
            elif data.get("execution_status") == "not_executed":
                # A fence receipt reports the original operation's state. It is
                # not another execution failure, especially when a read-only
                # observation is trying to reconcile an outstanding command.
                continue
            failures[operation] = failures.get(operation, 0) + 1
            thresholds[operation] = threshold
    # Evaluate the final state: a later successful observation or workspace
    # change can settle a failure sequence earlier in this same event batch.
    if refused >= REFUSALS_BEFORE_STOP:
        return "repeat:refused"
    for operation, count in failures.items():
        if count >= thresholds[operation]:
            return str(operation)
    return None
