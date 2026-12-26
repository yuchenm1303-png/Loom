"""web_fetch reads public pages, never this machine or its network, and in parts a small model can take whole."""

from __future__ import annotations

import json

import httpx
import pytest

from app.agent_runtime.tools import ToolContext
from app.agent_runtime.web_fetch import WebFetchError, public_url, read_page, readable_text, web_fetch_tool

PUBLIC = "93.184.216.34"


def _resolver(table=None):
    names = {"example.com": PUBLIC, "raw.githubusercontent.com": PUBLIC, "github.com": PUBLIC, **(table or {})}
    return lambda host: (names[host],)


def _serve(pages):
    seen = []

    def handle(request):
        seen.append(str(request.url))
        status, headers, body = pages[str(request.url)]
        return httpx.Response(status, headers=headers, content=body)

    return httpx.MockTransport(handle), seen


def _html(body, title="Page"):
    return (200, {"content-type": "text/html; charset=utf-8"},
            f"<!doctype html><html><head><title>{title}</title><style>.a{{}}</style></head>"
            f"<body>{body}</body></html>".encode())


def _context(tmp_path, limit=None):
    services = {"tool_output_token_limit": limit} if limit else {}
    return ToolContext(session_id="s", turn_id="t", workspace=tmp_path, services=services)


def test_reads_the_article_of_a_page_without_scripts_or_navigation():
    article = "<h1>Heading</h1><p>" + "The body of the article. " * 20 + "</p><ul><li>one</li><li>two</li></ul>"
    title, text = readable_text(_html(f"<nav>Home Pricing<svg><title>menu icon</title></svg></nav>"
                                      f"<article>{article}</article>"
                                      "<script>var secret = 1</script><footer>Terms</footer>", "A  title")[2].decode())

    assert title == "A title"
    assert text.startswith("Heading")
    assert "- one" in text and "- two" in text
    assert "secret" not in text and "Pricing" not in text and "Terms" not in text


def test_a_page_with_no_main_column_keeps_all_its_words():
    _, text = readable_text(_html("<div>Left</div><main>x</main><div>Right words</div>")[2].decode())

    assert "Left" in text and "Right words" in text


def test_a_github_file_page_is_read_as_the_file_itself():
    raw = "https://raw.githubusercontent.com/o/r/main/docs/guide.md"
    transport, seen = _serve({raw: (200, {"content-type": "text/plain; charset=utf-8"}, b"# Guide\r\n\r\nStep 1\r\n")})

    page = read_page("https://github.com/o/r/blob/main/docs/guide.md?plain=1#L3", transport=transport,
                     resolver=_resolver())

    assert seen == [raw]
    assert page["text"] == "# Guide\n\nStep 1\n"


@pytest.mark.parametrize("url", [
    "http://localhost:8080/", "http://127.0.0.1/", "http://10.0.0.4/", "http://192.168.1.1/admin",
    "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://2130706433/",
    "http://198.18.0.5/", "http://router/", "http://nas.local/", "http://user:secret@example.com/",
    "file:///etc/passwd", "ftp://example.com/a", "http://inside.example.com/", "http://metadata.google.internal/",
])
def test_addresses_on_this_machine_or_network_are_refused(url):
    with pytest.raises(WebFetchError):
        public_url(url, resolver=_resolver({"inside.example.com": "10.1.2.3"}))


def test_a_fake_ip_proxy_answer_does_not_make_a_public_name_private():
    url = "https://docs.python.org/3/"
    assert public_url(url, resolver=_resolver({"docs.python.org": "198.18.0.171"})) == url


def test_a_redirect_into_the_local_network_is_not_followed():
    transport, seen = _serve({"https://example.com/a": (302, {"location": "http://192.168.1.1/admin"}, b"")})

    with pytest.raises(WebFetchError, match="public"):
        read_page("https://example.com/a", transport=transport, resolver=_resolver())

    assert seen == ["https://example.com/a"]


def test_redirects_are_followed_between_public_pages():
    transport, seen = _serve({
        "https://example.com/a": (301, {"location": "/b"}, b""),
        "https://example.com/b": _html("<p>Arrived.</p>"),
    })

    page = read_page("https://example.com/a", transport=transport, resolver=_resolver())

    assert page["url"] == "https://example.com/b" and page["text"] == "Arrived."


@pytest.mark.parametrize("statuses,read", [((503, 200), True), ((502, 504), False), ((404, 200), False)])
def test_a_passing_gateway_error_is_tried_once_more(monkeypatch, statuses, read):
    from app.agent_runtime import web_fetch

    monkeypatch.setattr(web_fetch, "_RETRY_AFTER_SECONDS", 0)
    answers = list(statuses)
    transport = httpx.MockTransport(lambda request: httpx.Response(
        answers.pop(0), headers={"content-type": "text/plain"}, content=b"here"))

    if read:
        assert read_page("https://example.com/a", transport=transport, resolver=_resolver())["text"] == "here"
        return
    with pytest.raises(WebFetchError, match=f"HTTP {statuses[0 if statuses[0] == 404 else 1]}"):
        read_page("https://example.com/a", transport=transport, resolver=_resolver())


def test_endless_redirects_stop():
    transport, seen = _serve({"https://example.com/a": (302, {"location": "/a"}, b"")})

    with pytest.raises(WebFetchError, match="too many redirects"):
        read_page("https://example.com/a", transport=transport, resolver=_resolver())

    assert len(seen) == 6


def test_a_long_page_comes_in_parts_that_reach_a_small_model_whole(tmp_path):
    body = "".join(f"第{index}行：这是一段很长的说明文字，用来检查分段读取。\n" for index in range(400))
    transport, seen = _serve({"https://example.com/long": (200, {"content-type": "text/markdown"}, body.encode())})
    tool = web_fetch_tool(transport=transport, resolver=_resolver())
    context, offset, parts = _context(tmp_path, limit=1024), 0, []

    while offset is not None:
        result = tool.handler(context, {"url": "https://example.com/long", "offset": offset})
        sent = json.loads(result.model_payload(max_tokens=1024, call_id="call_abcdefgh"))
        assert sent["content"] == result.content, "the runtime had to cut a part"
        parts.append(result.content.split("\n\n", 1)[1].rsplit("\n\n[", 1)[0])
        offset = result.data["next_offset"]

    assert "".join(part if part.endswith("\n") else part + "\n" for part in parts) == body
    assert 2 < len(parts) < 40
    assert seen == ["https://example.com/long"], "reading on must not download the page again"


def test_without_a_known_limit_a_part_is_large(tmp_path):
    body = "word " * 6000
    transport, _ = _serve({"https://example.com/long": (200, {"content-type": "text/plain"}, body.encode())})

    result = web_fetch_tool(transport=transport, resolver=_resolver()).handler(
        _context(tmp_path), {"url": "https://example.com/long"})

    assert 11_000 < result.data["next_offset"] <= 12_000


@pytest.mark.parametrize("answer,words", [
    ((404, {"content-type": "text/html"}, b"gone"), "HTTP 404"),
    ((200, {"content-type": "image/png"}, b"\x89PNG"), "image/png"),
    ((200, {}, b"\x00\x01\x02binary"), "binary"),
])
def test_what_cannot_be_read_is_said(tmp_path, answer, words):
    transport, _ = _serve({"https://example.com/x": answer})

    result = web_fetch_tool(transport=transport, resolver=_resolver()).handler(
        _context(tmp_path), {"url": "https://example.com/x"})

    assert not result.ok and words in result.content


def test_it_needs_permission_reads_only_and_is_a_web_search_capability(tmp_path):
    from app.agent_runtime.contracts import ToolEffect
    from app.agent_runtime.local_inference import CORE_TOOLS
    from app.agent_runtime.tools import tool_capability_name

    tool = web_fetch_tool()

    assert tool.effect is ToolEffect.SENSITIVE and tool.reads_only and tool.stable_answer
    assert tool.started_marks() == {"reads_only": True, "lookup": True, "stable_answer": True}
    assert tool_capability_name("web_fetch") == "webSearch"
    assert "web_fetch" in CORE_TOOLS


def test_it_is_registered_with_or_without_a_search_provider(tmp_path):
    from app.agent_runtime import FileAgentSessionStore, WebSearchRuntime
    from app.agent_runtime.workspace_tools import loom_default_tools

    runtime = WebSearchRuntime(platform=None, store=FileAgentSessionStore(tmp_path / "state"),
                               tools=loom_default_tools(), auto_configure_web_search=False)

    assert runtime.tools.get("web_fetch") is not None and runtime.tools.get("web_search") is None
    runtime.close()


def test_an_address_read_through_search_also_reaches_a_small_model_whole(tmp_path):
    from dataclasses import replace

    from app.agent_runtime.web_fetch import page_reader
    from app.agent_runtime.web_search_tools import web_search_tools

    body = "".join(f"第{index}行：这是一段很长的说明文字。\n" for index in range(400))
    transport, _ = _serve({"https://example.com/long": (200, {"content-type": "text/plain"}, body.encode())})
    search = next(t for t in web_search_tools(object(), page_reader(transport=transport, resolver=_resolver()))
                  if t.name == "web_search")
    context = replace(_context(tmp_path, limit=1024), permission_mode="full-access")

    result = search.handler(context, {"query": "https://example.com/long"})
    sent = json.loads(result.model_payload(max_tokens=1024, call_id="call_abcdefgh"))

    assert result.ok and sent["content"] == result.content, "the runtime had to cut the page"
    assert "web_fetch with offset=" in sent["content"]


def test_search_results_keep_every_address_within_a_small_models_limit(tmp_path):
    from app.agent_runtime import WebSearchResponse, WebSearchResult
    from app.agent_runtime.web_search_tools import web_search_tools

    class Verbose:
        provider_name = "fake"

        def search(self, query, *, count=8):
            return WebSearchResponse(provider="fake", query=query, request_id="r", results=tuple(
                WebSearchResult(title=f"第{index}条结果的标题，写得比较长一些", url=f"https://example.com/docs/page-{index}",
                                snippet="这一段是很长的摘要内容。" * 80, source="example.com") for index in range(1, 9)))

    tool = next(t for t in web_search_tools(Verbose()) if t.name == "web_search")
    result = tool.handler(_context(tmp_path, limit=1024), {"query": "loom"})
    sent = json.loads(result.model_payload(max_tokens=1024, call_id="call_1"))

    assert sent["content"] == result.content, "the runtime had to cut the list"
    assert all(f"page-{index}" in sent["content"] for index in range(1, 9))
    assert "[8] 这一段" in sent["content"]
    assert sent["data"] == {"data_omitted": True, "exact_result_remains_in_durable_transcript": True,
                            "call_id": "call_1"}


def test_text_that_is_cut_is_still_reported_as_cut():
    from app.agent_runtime.tools import ToolResult

    sent = json.loads(ToolResult(True, "line\n" * 3000, {"big": "x" * 5000}).model_payload(max_tokens=600, call_id="c"))

    assert sent["data"]["truncated"] is True and sent["data"]["truncation"] == "head_tail"
    assert sent["data"]["call_id"] == "c" and "omitted from model context" in sent["content"]
