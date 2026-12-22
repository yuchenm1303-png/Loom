"""How a long goal ends: a verdict that can be read, follows from its own findings, and reaches the person; and how a
stopped goal goes on. Each case is one a real run lost (thread 262978b8, 2026-11-10)."""
import json

import pytest

from app.agent_runtime.contracts import AgentLimits, PermissionMode
from app.agent_runtime.durable_state import GoalStatus
from app.project_runner import goal, goal_common, goal_scope
from app.project_runner.runner import object_reply
from app.project_runner.service import _result_text
import test_project_goal as base
from test_project_goal_lines import exec_tool
from test_project_goal import DONE, PASSED, START, answer, busy, calling, conversation, failing, runtime_with_sub_agents, settle, state, tick  # noqa: F401

CHARTER = {"kind": "analysis", "deliverable": "一份能让审稿人判断的分析报告，包含数据来源、复现命令、结论和它们的局限说明，读者能据此自己重跑一遍并核对每个数字。",
           "criteria": ["报告里的每个数字都能由一条命令重跑得到", "结论与图表和数据的方向一致，没有写反", "局限与适用范围写在结论旁边"],
           "phases": ["读数据", "写报告"]}
CLAIMS = calling("weave_claims", {"claims": [{"claim": "误块率降到 0.009", "command": "python check.py", "output": "out.json"}]}, "call-claims")
ARGUED = calling("weave_goal", {"objective": "研究一晚", **CHARTER}, "call-goal")
TRUE = [{"statement": "校准后误块率下降", "follows": True, "why": "重算一致"}]


def verdict(word, **more):
    return json.dumps({"verdict": word, "summary": "查过了", "issues": [], **more}, ensure_ascii=False)


def said(request):
    return json.dumps([message.content for message in request.messages], ensure_ascii=False, default=str)


def checkers(service, source):
    return [item.node.session_id for item in service.runtime.agent_control.list_tree(source) if item.node.role == "goal-check"]


def refuse_once(runtime, platform):
    """The next request fails the turn, with no quiet retry inside it."""
    runtime.limits = AgentLimits(transport_retries=0)
    failing(platform, busy())


def finished(tmp_path, *after):
    service, runtime, platform, source = conversation(tmp_path, [START, DONE, answer("正在核验"), PASSED, *after])
    tick(service, source, 3)  # the claim, the verdict, the report
    return service, runtime, platform, source


# --- the verdict is read -------------------------------------------------------------------------------------------

@pytest.mark.parametrize("written", [r"正文 34 个 \citep 键", r"\alpha 与 \underline", r"C:\work\out", r"\beta 和 \frac{1}{2}", "两行\n文字"])
def test_a_verdict_is_read_whatever_backslashes_it_quotes(written):
    reply = '前言\n```json\n{"verdict":"passed","summary":"' + written + '"}\n```'
    found = goal._verdict(reply)
    assert found and found["verdict"] == "passed"
    if "\\b" in written or "\\c" in written:
        assert found["summary"] == written
    assert _result_text("goal-check", reply).startswith("passed: ")


def test_valid_json_is_read_unchanged():
    value = {"verdict": "passed", "summary": 'a\\b "c" \n\t/ \u4e2d \\citep \\\\x', "path": "C:\\new\\table"}
    for ascii_only in (True, False):
        text = json.dumps(value, ensure_ascii=ascii_only)
        assert goal_common.readable_json(text) == text and goal._verdict(text) == value


def test_a_broken_last_verdict_does_not_bring_an_earlier_one_back():
    assert goal._verdict('{"verdict":"needs_changes"} 改判：{"verdict":"passed","summary":"\\citep 都在"}')["verdict"] == "passed"


def test_a_workers_reply_is_read_the_same_way():
    assert object_reply('{"summary":"改了 C:\\work\\citep.py"}')["summary"].endswith("citep.py")


def test_a_checker_whose_reply_cannot_be_read_is_asked_again_not_replaced(tmp_path):
    service, runtime, platform, source = conversation(tmp_path, [
        START, DONE, answer("做完了"), answer('{"verdict":"passed","summary":"他说"好"了"}'), PASSED, answer("报告")])
    try:
        tick(service, source, 3)
        assert state(service, source)["checked"] is True
        assert len(checkers(service, source)) == 1, "the one that did the work, not a second whole check"
        assert any("could not read a verdict" in said(request) for request in platform.requests)
    finally:
        runtime.close()


# --- the verdict follows from its own findings ----------------------------------------------------------------------

def argued(tmp_path, *replies):
    return conversation(tmp_path, [ARGUED, CLAIMS, DONE, answer("做完了"), *replies])


def test_a_pass_over_a_statement_that_does_not_follow_goes_back(tmp_path):
    wrong = [*TRUE, {"statement": "T<1 说明 LLR 太大", "follows": False, "why": "除以小于 1 的数是放大，说明原来太小"}]
    service, runtime, platform, source = argued(tmp_path, answer(verdict("passed", reasoning=wrong)), answer("改好了"))
    try:
        tick(service, source, 3)
        assert state(service, source)["phase"] == "working" and state(service, source)["checks"] == 1
        assert "T<1 说明 LLR 太大" in said(platform.requests[-1]) and "说明原来太小" in said(platform.requests[-1])
    finally:
        runtime.close()


def test_a_pass_that_checked_no_reasoning_is_asked_for_it_once(tmp_path):
    service, runtime, platform, source = argued(tmp_path, answer(verdict("passed")), answer(verdict("passed")), answer("报告"))
    try:
        tick(service, source, 3)
        assert state(service, source)["checked"] is True, "asked once; it is not held for ever"
        assert sum('no \\"reasoning\\" list' in said(r).replace('\\\\', '\\') for r in platform.requests) == 1
        assert len(checkers(service, source)) == 1
    finally:
        runtime.close()


def test_only_deliverables_that_argue_are_asked_for_reasoning():
    assert goal._reasoned({"charter": {"kind": "writing"}}) and not goal._reasoned({"charter": {"kind": "software"}})
    assert not goal._reasoned({})


@pytest.mark.parametrize("more,expected", [
    ({}, "passed"), ({"major": ["图没有引用"]}, "needs_changes"), ({"criteria": [{"id": "C1", "met": False}]}, "needs_changes"),
    ({"criteria": [{"id": "C1", "met": True}], "minor": ["小问题"], "reasoning": TRUE}, "passed")])
def test_nothing_passes_over_what_the_checker_itself_found(more, expected):
    assert goal._settled({"verdict": "passed", **more})["verdict"] == expected


# --- the person hears how it ended ----------------------------------------------------------------------------------

def test_a_finished_goal_is_reported_to_the_person_once(tmp_path):
    service, runtime, platform, source = finished(tmp_path, answer("成果在 report.md，已通过核验"), answer("不该发生"))
    try:
        assert service.store.load(source).final_text == "成果在 report.md，已通过核验", "not 'being checked' for ever"
        assert "LOOM_GOAL_FINISHED" in said(platform.requests[-1]) and "跑过了，结果成立" in said(platform.requests[-1])
        shown = [e for e in runtime.store.events(source) if e.kind.value == "user_message" and e.data.get("source") != "goal"]
        assert len(shown) == 1, "the Host's note is not shown as the person's words"
        before = len(platform.requests)
        tick(service, source, 4)
        assert len(platform.requests) == before and state(service, source)["phase"] == "done"
    finally:
        runtime.close()


def test_an_unfinished_check_is_reported_as_not_verified(tmp_path):
    service, runtime, platform, source = conversation(tmp_path, [
        START, DONE, answer("做完了"), answer("无"), answer("无"), answer("无"), answer("无"), answer("没有核验完")])
    try:
        tick(service, source, 7)
        assert state(service, source)["checked"] is False and service.store.load(source).final_text == "没有核验完"
        assert "NOT verified" in said(platform.requests[-1])
    finally:
        runtime.close()


def test_a_report_a_busy_provider_refused_is_given_later(tmp_path):
    service, runtime, platform, source = conversation(tmp_path, [START, DONE, answer("正在核验"), PASSED, answer("成果在此")])
    try:
        tick(service, source)
        control = runtime.agent_control
        control.wait(source, checkers(service, source)[0], timeout_seconds=10)
        tick(service, source)
        refuse_once(runtime, platform)
        tick(service, source)
        record = service.weave_goals.get(source)
        assert record["report"] == "due" and record["reportTries"] == 1 and service.store.load(source).final_text != "成果在此"
        assert service.weave_retries.get(source) is None, "one owner of the retry"
        before = len(platform.requests)
        tick(service, source)
        assert len(platform.requests) == before, "it waits first"
        service.weave_goals.put(source, {**service.weave_goals.get(source), "reportAt": 1})
        tick(service, source, 2)
        assert service.store.load(source).final_text == "成果在此"
        assert service.weave_goals.get(source)["report"] == "done"
    finally:
        runtime.close()


def test_the_report_turn_changes_nothing_and_starts_no_new_goal(tmp_path):
    again = calling("weave_goal", {"objective": "再来一个"}, "call-again")
    service, runtime, platform, source = finished(tmp_path, again, answer("报告完毕"))
    try:
        assert state(service, source)["phase"] == "done" and state(service, source)["checked"] is True
        assert goal_scope.REPORT_ONLY[:40] in said(platform.requests[-1])
        turn = service.weave_goals.get(source)["reportTurn"]
        assert goal.reporting(service, source, turn) and not goal.reporting(service, source, "another")
    finally:
        runtime.close()


# --- a finished or paused goal is not a running one ------------------------------------------------------------------

def test_a_question_after_a_finished_goal_waits_out_a_busy_provider(tmp_path):
    service, runtime, platform, source = finished(tmp_path, answer("报告"), answer("成果在这里"))
    try:
        tick(service, source)
        refuse_once(runtime, platform)
        service.turn_start({"threadId": source, "input": "有什么成果吗", "weave": True})
        settle(service, source)
        record = service.weave_retries.get(source)
        assert record and record["attempts"] == 1, "a goal's record is not a running goal"
        service.weave_retries.put(source, {**record, "retryAt": 0})
        tick(service, source)
        assert service.store.load(source).final_text == "成果在这里"
    finally:
        runtime.close()


def test_the_report_turn_runs_nothing_that_changes_things(tmp_path):
    tools, runs = exec_tool()
    service, runtime, platform, _, source = base.build(tmp_path, [
        START, DONE, answer("正在核验"), PASSED, calling("read_it", {}, "call-read"),
        calling("run_it", {}, "call-run"), answer("报告完毕")], tools=tools)
    session = runtime.store.load(source)
    session.permission_mode = PermissionMode.FULL_ACCESS
    runtime.store.save(session)
    try:
        service.turn_start({"threadId": source, "input": "做完它", "weave": True})
        settle(service, source)
        tick(service, source, 3)
        assert len(runs) == 1, "a look at a file runs at once, with no task list first; a change does not"
        assert goal_scope.REPORT_ONLY[:40] in said(platform.requests[-1])
        assert service.store.load(source).final_text == "报告完毕"
    finally:
        runtime.close()


def test_a_question_asked_before_the_report_is_answered_first(tmp_path):
    service, runtime, platform, source = conversation(tmp_path, [START, DONE, answer("正在核验"), PASSED, answer("先答你"), answer("报告")])
    try:
        tick(service, source, 2)
        assert state(service, source)["phase"] == "done"
        refuse_once(runtime, platform)
        service.turn_start({"threadId": source, "input": "有什么成果吗", "weave": True})
        settle(service, source)
        record = service.weave_retries.get(source)
        assert record, "the question is kept although the report is still due"
        tick(service, source)
        assert service.weave_goals.get(source).get("reportTurn") is None, "the report does not push it aside"
        service.weave_retries.put(source, {**service.weave_retries.get(source), "retryAt": 0})
        tick(service, source)
        assert service.store.load(source).final_text == "先答你"
        tick(service, source, 3)
        assert service.store.load(source).final_text == "报告"
    finally:
        runtime.close()


def test_a_running_goals_failure_still_has_one_owner(tmp_path):
    service, runtime, platform, source = conversation(tmp_path, [START, answer("第一轮")])
    try:
        assert goal.drives(service, source, "any")
        refuse_once(runtime, platform)
        tick(service, source, 2)
        assert service.weave_retries.get(source) is None and service.weave_goals.get(source)["failures"] == 1
    finally:
        runtime.close()


# --- a stopped goal goes on as itself --------------------------------------------------------------------------------

PAUSE = calling("mark_thread_goal", {"status": "paused"}, "call-pause")
RESUME = calling("weave_control", {"action": "resume"}, "call-resume")


def paused(tmp_path, *after):
    service, runtime, platform, source = conversation(tmp_path, [ARGUED, CLAIMS, answer("第一轮"), answer("第二轮"), PAUSE, answer("已暂停"), *after])
    tick(service, source)
    service.turn_start({"threadId": source, "input": "请先暂停一下", "weave": True})
    settle(service, source)
    assert runtime.get_goal(source).status is GoalStatus.PAUSED
    return service, runtime, platform, source


def test_going_on_after_a_pause_resumes_the_same_goal(tmp_path):
    service, runtime, platform, source = paused(tmp_path, RESUME, answer("接着做"), answer("下一轮"))
    try:
        started = service.weave_goals.get(source)["startedAt"]
        service.turn_start({"threadId": source, "input": "继续吧", "weave": True})
        settle(service, source)
        record = service.weave_goals.get(source)
        assert runtime.get_goal(source).status is GoalStatus.ACTIVE and record["startedAt"] == started
        assert record["charter"]["kind"] == "analysis" and record["claims"], "its charter and claims are still there"
        assert "Long goal resumed" in said(platform.requests[-1])
        assert any("weave_control with action=resume" in said(r) for r in platform.requests), "the lead was told how"
        tick(service, source)
        assert service.store.load(source).final_text == "下一轮", "and the Host brings it back"
    finally:
        runtime.close()


def test_a_new_goal_does_not_quietly_replace_a_paused_one(tmp_path):
    new = {"objective": "只把论文排版打包"}
    service, runtime, platform, source = paused(
        tmp_path, calling("weave_goal", new, "call-n1"), calling("weave_goal", {**new, "replaces": "用户说原来的研究不做了，换成只排版"}, "call-n2"), answer("好"))
    try:
        service.turn_start({"threadId": source, "input": "继续吧", "weave": True})
        settle(service, source)
        assert any("which a new goal would drop" in said(r) for r in platform.requests), "refused once, with the way back"
        assert runtime.get_goal(source).objective == "只把论文排版打包", "said to be different work, it is accepted"
    finally:
        runtime.close()


def test_the_person_stopping_the_turn_that_resumed_pauses_it_again(tmp_path):
    service, runtime, platform, source = paused(tmp_path, RESUME, answer("接着做"), answer("不该发生"))
    try:
        service.turn_start({"threadId": source, "input": "继续吧", "weave": True})
        settle(service, source)
        session = service.store.load(source)
        session.status = type(session.status).CANCELLED
        service.store.save(session)
        before = len(platform.requests)
        tick(service, source, 2)
        assert runtime.get_goal(source).status is GoalStatus.PAUSED and len(platform.requests) == before
    finally:
        runtime.close()


def test_there_is_nothing_to_resume_in_a_finished_goal(tmp_path):
    service, runtime, _, source = finished(tmp_path, answer("报告"))
    try:
        tick(service, source)
        assert goal.unfinished(service, source) == ""
        with pytest.raises(ValueError, match="no unfinished long goal"):
            goal.resume_on_request(service, source)
    finally:
        runtime.close()


def test_a_question_beside_a_paused_goal_waits_out_a_busy_provider(tmp_path):
    service, runtime, platform, source = paused(tmp_path, answer("在这里"))
    try:
        refuse_once(runtime, platform)
        service.turn_start({"threadId": source, "input": "做到哪了", "weave": True})
        settle(service, source)
        assert service.weave_retries.get(source), "nothing else brings a paused goal's conversation back"
    finally:
        runtime.close()
