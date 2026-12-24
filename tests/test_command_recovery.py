import json
import zipfile
from dataclasses import replace

from app.agent_runtime import AgentRuntime, AgentStatus, FileAgentSessionStore, PermissionMode
from app.agent_runtime.builtin_tools import builtin_read_only_tools
from app.agent_runtime.process_tools import exec_tool
from app.agent_runtime.tools import ToolContext, ToolRegistry, ToolResult
from app.ai import AGENT_FAST_ROLE, ModelResponse, ToolCall
from app.attachments import attachment_manifest, stage_attachments


def run_calls(tmp_path, batches):
    executed = []
    requests = []

    def handler(context, arguments):
        executed.append(arguments["argv"][-1])
        return ToolResult(executed[-1] == "fixed", "diagnostic")

    class Platform:
        def execute_chat(self, profile, request):
            requests.append(request)
            if not batches:
                return ModelResponse(text="done")
            calls = tuple(ToolCall(call_id=f"{len(requests)}-{i}", name="exec",
                                   arguments={"argv": ["python", "-c", value]})
                          for i, value in enumerate(batches.pop(0)))
            return ModelResponse(tool_calls=calls)

    runtime = AgentRuntime(platform=Platform(), store=FileAgentSessionStore(tmp_path / "state"),
                           tools=ToolRegistry((replace(exec_tool(), handler=handler),)))
    session = runtime.create_session(AGENT_FAST_ROLE.role_id, workspace_dir=tmp_path,
                                     permission_mode=PermissionMode.FULL_ACCESS)
    result = runtime.start_turn(session.session_id, "inspect")
    return executed, requests, result


def test_identical_failures_do_not_keep_launching(tmp_path):
    executed, requests, result = run_calls(tmp_path, [["bad"]] * 12)
    assert executed == ["bad", "bad"]
    assert len(requests) == 4
    assert result.status is AgentStatus.LIMIT_REACHED
    assert "failed twice" in str(requests[-1].messages)


def test_recovery_and_deliberate_repeats(tmp_path):
    executed, _, result = run_calls(tmp_path, [["bad"]]*3 + [["fixed"]]*3 + [["bad"]])
    assert result.status is AgentStatus.COMPLETED
    assert executed == ["bad", "bad", "fixed", "fixed", "fixed", "bad"]


def test_batch_does_not_bypass_failure_budget(tmp_path):
    executed, _, result = run_calls(tmp_path, [["bad"]*6])
    assert executed == ["bad", "bad"]
    assert result.status is AgentStatus.LIMIT_REACHED


def test_zip_path_escapes_rejected_before_launch(tmp_path):
    broken = "shutil.unpack_archive(r'C:\temp\test.zip', 'out')"
    executed, requests, result = run_calls(tmp_path, [[broken]] * 12)
    assert not executed
    assert "forward slashes" in str(requests[1].messages)
    assert result.status is AgentStatus.LIMIT_REACHED


def test_valid_scripts_preserve_whitespace(tmp_path):
    code = "if x:\n\tprint('C:/temp/test.zip')"
    executed, _, _ = run_calls(tmp_path, [[code]])
    assert executed == [code]


def test_attachment_listing_and_bounded_zip_read(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    source = tmp_path / "测试.ZIP"
    with zipfile.ZipFile(source, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("目录/a.txt", "正常")
        archive.writestr("bin", b"\0abc")
        archive.writestr("../outside", "never extracted")
        archive.writestr("large", " " * 2097153)
        archive.writestr("paged", "好" * 4096 + "end")
        for i in range(40):
            archive.writestr(str(i), "x")
    staged = stage_attachments([{"path": str(source), "name": source.name}],
                               workspace=workspace, turn_id="abcd1234")
    assert "read_workspace_text" in attachment_manifest(staged)
    tool = builtin_read_only_tools().get("read_workspace_text")

    def read(**kw):
        return tool.handler(ToolContext("s", "t", workspace), {"path": staged[0].relative_path, **kw})

    assert json.loads(read().content)["next_offset"] == 40
    assert json.loads(read(offset=40).content)["count"] == 45
    assert read(member="paged").data["next_offset"] == 4096
    assert read(member="paged", offset=4096).content == "end"
    assert read(member="目录/a.txt").content == "正常"
    assert not read(member="bin").ok
    assert not read(member="large").ok
    assert not read(member="missing").ok
    assert not (workspace / "outside").exists()
    staged[0].path.write_bytes(b"broken")
    assert not read().ok


def test_last_diagnostic_precedes_startup_noise():
    from app.agent_runtime.process_runtime import ProcessSnapshot, ProcessState
    from app.agent_runtime.process_tools import _result_from_snapshot
    from app.agent_runtime.sandbox import SandboxBackend, SandboxMode, SandboxPolicy, SandboxSnapshot

    sandbox = SandboxSnapshot(SandboxPolicy.OFF, SandboxMode.DISABLED, SandboxBackend.NONE, False, False, "")
    stderr = "startup warning\n" * 100 + "ReadError: invalid archive\n"
    snap = ProcessSnapshot("proc", ("python",), ".", "full_access", ProcessState.EXITED,
                           False, 1, "", stderr, sandbox, "pipe", False)
    result = _result_from_snapshot(snap)
    assert result.content.index("ReadError") < result.content.index("startup warning")
    assert result.data["stderr"] == stderr
