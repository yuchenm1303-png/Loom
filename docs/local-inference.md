# Local inference in Loom

Loom automatically enables lightweight inference for OpenAI-compatible
sessions whose model ID ends in `-local` and whose HTTP(S) base URL points to
`localhost` or a literal loopback IP. For example, `qwen-local` at
`http://127.0.0.1:18981/v1` qualifies. No DNS lookup or hardware probe is used.

Set `LOOM_LOCAL_MODEL_MODE=off` in the host environment to disable this
behavior. Set it to `on` to include other model IDs at loopback endpoints.
Restart the host after changing the environment.

- In automatic tool selection, common editing, process and planning tools
  stay available. Use `tool_search` with an English capability or exact name
  for specialist tools. Matches stay available for the rest of the turn.
  Manual selections, chat-only mode and Weave keep their existing tool sets.
- The local schema target of 2,400 estimated tokens is soft. Validation rules,
  permission checks and the configured context window still apply. A search
  may add a model round and change the cache prefix.
- Automatic titles wait while the same session is running or awaiting approval.
  This does not arbitrate requests across unrelated sessions or other clients.
- `web_search` and `web_fetch` stay available. Search returns leads; `web_fetch`
  reads the page at an address, in parts sized to the model's per-result limit
  (`tool_output_token_limit` in the model profile).
- The mid-turn progress reminder is left out: a small model reads a trailing user
  item as a new message from the person and starts the task over.

For every model, a third identical lookup in one turn (a web search, a page
read, a tool search, reading a saved result) with nothing done in between is not
run, and three such refusals in a row end the turn. Reading files is only warned
about, since a file can change on its own; tools that wait or watch are not
affected.

Loom can run the model server itself. List it in `local-servers.json` in the
Loom home, and a request to that address starts it when nothing is listening,
and it is stopped after `idle_minutes` (10 by default) without a request, or
when the Host exits. A server you started by hand is used and left running.

```json
{"servers": [{"base_url": "http://127.0.0.1:18981/v1",
              "command": ["C:/llm/llama-server.exe", "-m", "model.gguf", "--port", "18981"],
              "cwd": "C:/llm", "path": [], "prepare": [], "idle_minutes": 10}]}
```

To compare performance, use a new session per mode with identical tools and
prompt, and record model input tokens, cached tokens, prompt evaluation time
and tool round count separately. Run the local regression checks with
`python -m pytest tests/test_tool_search_runtime.py tests/test_app_server_auto_titles.py`.
