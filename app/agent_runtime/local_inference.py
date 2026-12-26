"""Lightweight defaults for single-slot, OpenAI-compatible local inference."""

import os
from ipaddress import ip_address
from urllib.parse import urlsplit

from .contracts import AgentSession


def local_inference(session: AgentSession) -> bool:
    mode = os.getenv("LOOM_LOCAL_MODEL_MODE", "auto").strip().lower()
    if mode in {"off", "0", "false"}:
        return False
    if getattr(session, "model_provider", "") != "openai-compatible":
        return False
    try:
        url = urlsplit(session.model_base_url)
        host = url.hostname
        if url.scheme not in ("http", "https") or not host or url.username is not None:
            return False
        if url.port == 0 or (host != "localhost" and not ip_address(host).is_loopback):
            return False
    except ValueError:
        return False
    # A loopback server can also be a gateway to a remote provider.
    return mode in {"on", "1", "true"} or session.model.casefold().endswith("-local")


# Keep process lifecycle and durable result recovery together with their producers.
CORE_TOOLS = frozenset({
    "tool_search", "exec", "exec_wait", "exec_write", "exec_interrupt", "exec_terminate",
    "apply_patch", "list_workspace_files", "read_workspace_text", "search_workspace_text",
    "read_durable_tool_result", "update_plan", "manage_plan", "web_search", "web_fetch",
})
