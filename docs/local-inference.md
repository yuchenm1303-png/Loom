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

To compare performance, use a new session per mode with identical tools and
prompt, and record model input tokens, cached tokens, prompt evaluation time
and tool round count separately. Run the local regression checks with
`python -m pytest tests/test_tool_search_runtime.py tests/test_app_server_auto_titles.py`.
