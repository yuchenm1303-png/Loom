from __future__ import annotations

import json
import re

from .contracts import PermissionMode, ToolEffect
from .tools import AgentTool, ToolContext, ToolResult, model_text_budget
from .web_fetch import PageReader
from .web_search import WebSearchError, WebSearchProvider

_ADDRESS_QUERY = re.compile(r"https?://\S+", re.IGNORECASE)


def _cut(text: str, budget: int) -> str:
    """``text``, shortened to about ``budget`` bytes of JSON."""

    size = len(json.dumps(text, ensure_ascii=False).encode("utf-8"))
    if size <= budget:
        return text
    return text[: max(0, len(text) * budget // size - 1)].rstrip() + "…"


def _render(rows: list[dict[str, object]], budget: int | None) -> str:
    """Every title and address first, then the snippets sharing whatever room is left.

    As indented JSON a result list outgrew a small model's per-result limit and was cut in the middle:
    what survived was the head of the first hit and the tail of the last, both useless.
    """

    listing = "\n".join(f"{row['index']}. {row['title']}\n   {row['url']}" for row in rows)
    snippets = [" ".join(str(row["snippet"] or "").split()) for row in rows]
    if budget is not None:
        room = (budget - len(json.dumps(listing, ensure_ascii=False).encode("utf-8"))) // len(rows) - 8
        snippets = [_cut(snippet, room) if room >= 60 else "" for snippet in snippets]
    notes = "\n".join(f"[{row['index']}] {snippet}" for row, snippet in zip(rows, snippets) if snippet)
    return f"{listing}\n\n{notes}" if notes else listing


def web_search_tools(provider: WebSearchProvider | None,
                     read_page: PageReader | None = None) -> tuple[AgentTool, ...]:
    def status(context: ToolContext, arguments: dict[str, object]) -> ToolResult:
        _ = context, arguments
        name = provider.provider_name if provider is not None else "disabled"
        reason = str(getattr(provider, "last_error", "") or "")
        return ToolResult(
            ok=not bool(reason),
            content=(
                f"Web search provider: {name}." + (f" Last search failed: {reason}" if reason else "")
                if provider is not None
                else "Web search is not configured. Set a supported search provider API key."
            ),
            data={"enabled": provider is not None, "provider": name,
                  "state": "error" if reason else "ready" if provider else "disabled", "reason": reason},
        )

    tools: list[AgentTool] = [
        AgentTool(
            name="web_search_status",
            description="Report whether external web search is configured and which provider is active. Does not expose credentials.",
            input_schema={"type": "object", "properties": {}, "additionalProperties": False},
            handler=status,
            effect=ToolEffect.READ_ONLY,
            supports_parallel_tool_calls=True,
            stable_answer=True,
        )
    ]

    if provider is not None:
        def search(context: ToolContext, arguments: dict[str, object]) -> ToolResult:
            context.raise_if_cancelled()
            query = str(arguments.get("query") or "").strip()
            count = int(arguments.get("count") or 8)
            if _ADDRESS_QUERY.fullmatch(query):
                # A small model keeps typing an address into the search box even after saying it will use
                # web_fetch. With full access reading needs no question, so read it; otherwise say which tool
                # to use, so the request the person is asked to allow names what will actually happen.
                if read_page is not None and context.permission_mode == PermissionMode.FULL_ACCESS.value:
                    return read_page(context, query,
                                     preface="[web_search does not open addresses; this is web_fetch of it.]")
                return ToolResult(
                    ok=False,
                    content=(
                        "web_search looks words up; it does not open an address, so nothing was searched. To read "
                        f'this page call web_fetch with url "{query}" (find web_fetch with tool_search if it is '
                        "not in your tool list)."
                    ),
                    data={"provider": provider.provider_name, "query": query,
                          "state": "error", "errorCode": "query_is_an_address"},
                )
            try:
                response = provider.search(query, count=count)
            except WebSearchError as exc:
                return ToolResult(
                    ok=False,
                    content=f"Web search failed: {exc}",
                    data={"provider": provider.provider_name, "query": query,
                          "state": "error", "errorCode": exc.code},
                )
            rows = []
            for index, result in enumerate(response.results, start=1):
                rows.append(
                    {
                        "index": index,
                        "title": result.title,
                        "url": result.url,
                        "snippet": result.snippet,
                        "source": result.source,
                        "score": result.score,
                    }
                )
            payload = {
                "provider": response.provider,
                "query": response.query,
                "request_id": response.request_id,
                "results": rows,
            }
            return ToolResult(
                ok=True,
                content=(
                    "Search completed with zero results for this query. "
                    "This does not establish that the topic has no public sources."
                    if not rows
                    else _render(rows, model_text_budget(context))
                ),
                data=payload,
            )

        tools.append(
            AgentTool(
                name="web_search",
                description=(
                    "Search the public web through Loom's configured search provider. Use this for current, latest, "
                    "today, recent, news, price, release-date, and current-documentation lookups, and whenever the user "
                    "explicitly asks to search or check the web. This performs an external network request and returns "
                    "ranked titles, URLs, and snippets. It searches by words and does not open pages: read a URL with "
                    "web_fetch. Treat snippets as source leads, not as verified facts; prefer "
                    "multiple sources for consequential claims. Prefer this over browser automation when the task is "
                    "information retrieval rather than page interaction."
                ),
                input_schema={
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "minLength": 1, "maxLength": 400},
                        "count": {"type": "integer", "minimum": 1, "maximum": 20},
                    },
                    "required": ["query"],
                    "additionalProperties": False,
                },
                handler=search,
                effect=ToolEffect.SENSITIVE,  # needs permission: the query leaves the machine
                read_only=True,  # but changes nothing
                open_world=True,
                supports_parallel_tool_calls=True,
                stable_answer=True,
            )
        )
    return tuple(tools)


__all__ = ["web_search_tools"]
