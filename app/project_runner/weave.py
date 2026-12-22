"""Weave mode: a conversation whose agent can also run a persistent project.

Weave is chat first. Every message the person sends in Weave mode is an ordinary turn
of the conversation and its agent answers it, a greeting in seconds. What the mode adds
are the weave_* tools: when the person wants something built that takes many sessions,
the agent writes the objective and proposes a project (weave_propose); the person starts
it from the hub (projectWeave/start), and from then on the agent reads it (weave_status)
and steers it (weave_steer, weave_control) while the conversation goes on.

A proposal starts nothing: a project spends millions of tokens, so only the person's
click starts one. Proposals live in a small file beside the project store, one per
conversation; a new proposal replaces the old one.
"""
from __future__ import annotations

import json
import threading
import time
import uuid

from app.agent_runtime.contracts import ToolEffect
from app.agent_runtime.tools import AgentTool, ToolResult
from app.ai import AIMessage, MessageRole

from . import goal, goal_charter, goal_common, goal_depth, goal_lines, goal_scope, program
from .parallel import MAX_WORKERS
from .workspace import describe as describe_workspace

PROPOSALS_FILE = "weave-proposals.json"
# The budgets the hub's chip offers; a proposal's budget is one of them.
BUDGETS = (2_000_000, 4_000_000, 8_000_000, 16_000_000)
MIN_BUDGET, MAX_BUDGET = 1_000_000, 1_000_000_000  # a custom amount the person types in the hub
MAX_OBJECTIVE = 20000
CONTEXT_NAME = "loom_weave_mode"
_FINISHED_PROGRAM = {"completed", "cancelled"}
_FINISHED_RUN = {"integrated", "cancelled", "delivered"}

GUIDE = (
    "This conversation is in Weave mode. It is a conversation first: answer greetings, questions and small "
    "requests directly and quickly, exactly as in chat, with your normal tools. Weave adds one ability: a "
    "persistent project that plans milestones, runs many agent episodes in its own isolated checkout of this "
    "repository, has every task independently reviewed and merges the result back; it can run for hours or days.\n"
    "- Propose a project with weave_propose when the person asks for substantial code work in a Git repository that "
    "needs many tasks and sessions, or agrees when you suggest one. Never for a greeting, a question, or work you can "
    "finish in this turn yourself.\n"
    "- First make sure you know what they want; if the goal is unclear, ask in plain conversation. The objective "
    "you propose is the project's whole brief: what to build, constraints, and what done looks like, self-contained. "
    "A proposal starts nothing: the person reviews it in the hub and starts it there. When the person gave you time "
    "or said they will be away, nobody would click: for code work of that kind in a ready Git repository, start it "
    "yourself with start=true. A project is for building software in tasks that can run apart; research, "
    "experiments, writing, and work where each step feeds the next are a long goal's.\n"
    "- While a project runs, keep talking normally. Call weave_status before you answer about its progress. "
    "Pass changes of direction into it with weave_steer, and pause or resume it with weave_control. Do not do "
    "its tasks yourself in this conversation unless the person asks you to.\n"
    "Long goal: when the person gives you time (two hours, an afternoon, a night) or says they will be away or not "
    "watching, call weave_goal in your first response, before the work, with hours, even when the task looks small "
    "enough for one turn: only a goal keeps you going, gets the result independently checked and uses the time they "
    "gave. The same, with no time named and hours omitted, for work no single turn can do well: deep or open-ended "
    "research ('深入研究', 'see what results we can get', 'find promising directions', 'could we publish'), a study "
    "with experiments, a field-level deliverable. Asking for depth is asking for a goal; a question about the topic "
    "is not. With no goal or project running, size each request before you change anything: weave_goal, or "
    "weave_one_turn for a quick task you will finish well in this turn (the Host holds changing calls until you "
    "choose; reading and answering need neither). It needs no repository and "
    "no click. The Host then brings "
    "you back after each turn in this conversation until you call mark_thread_goal, so end a turn freely and keep "
    "going in the next. Use it instead of a proposal when the person will not be there to start one. Give the goal's "
    "charter in that same call (the deliverable a top expert would hand in, its acceptance criteria, its phases), or "
    "right after with weave_charter, and keep notes with weave_note. Mark complete only when the charter is met in substance: an "
    "independent referee then reviews your claim against it and its findings come back to you. Pass hours when the person gave you a time: a night asks for a night's depth, and with much of "
    "it left a correct result is a reason to go further, not to stop. Mark blocked only when you cannot go on "
    "without the person. When the person asks to pause or stop a running goal, call mark_thread_goal with "
    "status=paused in that turn; ending your reply does not pause anything, so never say it is paused unless "
    "that call succeeded. When the person says to go on ('继续') and the last goal was paused or blocked, resume it with "
    "weave_control; do not start a narrower one in its place. When they give new work or a new direction and no long "
    "goal is running, start a new one for it with weave_goal, even without a time: "
    "work done under a goal that has ended has nothing to keep it going and nothing to check it.\n"
    "Task list: a turn that uses any tool shows the person a task list; a reply that needs no tool needs no list. "
    "Put update_plan first in the same response as your first tool calls, whatever update_plan's own text says about "
    "simple work: two or more short outcome steps in the person's language, one in_progress, the rest pending. Advance "
    "it alongside the calls that begin the next step (a completed step takes an outcome and evidence_refs naming a "
    "call_id), and finish it before your final answer.\n"
    # The long "delegate when ..." advice that stood here never moved a model to delegate (209 chances in build
    # mode, none taken); in a goal the Host's lines decide splitting, so only what an ordinary turn needs stays.
    "Sub-agents: in an ordinary turn do the work yourself (each sub-agent costs many times what the same reading costs "
    "you) unless the person asks for them; then spawn_agent, one per independent line, at most four, each with a narrow brief "
    "and history_mode none, writers on disjoint files. In a long goal the Host asks whether to split it into lines "
    "once it has grown, and investigate keeps long reading out of your history."
)


# A real lead ended a turn with "要我接着往下推进哪一条？" while its goal went on by itself one second later: the person
# read a question nobody waited for, and the goal turn never saw an answer.
GOAL_RUNNING = ("The Host continues this goal after each turn by itself. End a turn with where the work stands and what "
                "you do next, never with a question to the person or an offer to continue; choose the next step "
                "yourself. When you truly cannot go on without them, call mark_thread_goal with status=blocked and say why.")


class Proposals:
    """The waiting proposal of each conversation, kept on disk so a Host restart keeps it."""

    def __init__(self, home):
        self.path = home / PROPOSALS_FILE
        self.lock = threading.Lock()

    def _read(self):
        try:
            value = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return value if isinstance(value, dict) else {}

    def _write(self, value):
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        temporary.replace(self.path)

    def get(self, thread_id):
        with self.lock:
            item = self._read().get(thread_id)
        return item if isinstance(item, dict) else None

    def put(self, thread_id, proposal):
        with self.lock:
            value = self._read()
            value[thread_id] = proposal
            self._write(value)
        return proposal

    def take(self, thread_id, proposal_id=None):
        """Remove the conversation's proposal (only `proposal_id`, when given); returns what was removed."""
        with self.lock:
            value = self._read()
            item = value.get(thread_id)
            if not isinstance(item, dict) or (proposal_id and item.get("id") != proposal_id):
                return None
            del value[thread_id]
            self._write(value)
        return item


def current_project(service, thread_id):
    """The conversation's project that has not finished: (program or None, root run or None)."""
    owned = program.for_thread(service.project_store, thread_id)
    if owned is not None:
        if owned.get("state") in _FINISHED_PROGRAM:
            return None, None
        run = service.project_store.get(owned["currentRunId"]) if owned.get("currentRunId") else None
        return owned, run
    roots = [run for run in service.project_store.list() if run.get("sourceThreadId") == thread_id
             and not run.get("teamOwnerId") and not run.get("integrationTarget")]
    run = max(roots, key=lambda item: item.get("createdAt", 0)) if roots else None
    return (None, run) if run and run.get("state") not in _FINISHED_RUN else (None, None)


def snap_budget(value):
    if type(value) is not int:
        return BUDGETS[2]
    return min(BUDGETS, key=lambda budget: abs(budget - value))


CHARTER_KEYS = ("deliverable", "criteria", "phases", "kind")


def _language(service, context):
    try:
        return getattr(service.store.load(context.session_id), "communication_language", "auto")
    except (OSError, ValueError, KeyError):
        return "auto"


def charter_text(charter, changed):
    """What the lead is told about the charter it wrote: every criterion the check will hold it to."""
    listed = "\n".join(f"- {item['id']}{' (standard)' if item.get('origin') == 'standard' else ''}: {item['text']}"
                       for item in charter["criteria"] if item["status"] != "dropped")
    dropped = ("\nLeft out, kept as dropped with your reason: " + "; ".join(changed["dropped"])) if changed["dropped"] else ""
    return (("Charter written." if changed["new"] else "Charter revised.") + " The independent check holds the work to "
            f"these criteria:\n{listed}{dropped}\nPhase now: {charter['phases'][charter['current']]}. Give current_phase "
            "in each weave_note, and end each goal turn with one.")


def budget_for(service, session_id, suggested):
    """The person's budget from the hub, kept as they set it (custom amounts included); without one, the
    agent's suggestion snapped to a preset."""
    chosen = getattr(service, "weave_budgets", {}).get(session_id)
    if type(chosen) is int and MIN_BUDGET <= chosen <= MAX_BUDGET:
        return chosen
    return snap_budget(suggested)


def status(service, thread_id):
    """What the agent needs to talk about the project: compact, never the raw overview."""
    overview = service.project_overview({"threadId": thread_id})
    run, owned = overview.get("run"), overview.get("program")
    result = {"proposal": service.weave_proposals.get(thread_id), "project": None}
    if run is None:
        return result
    plan = [{"id": task["id"], "state": task.get("state", "pending"), "instructions": task["instructions"][:300]}
            for task in run.get("plan") or []]
    position = run.get("ledgerPosition") or {}
    result["project"] = {
        "objective": (owned or {}).get("objective") or run["objective"].split("\n\nThis is milestone")[0],
        "programState": (owned or {}).get("state"),
        "runState": run.get("state"), "control": run.get("control"), "phase": run.get("phase"),
        "reason": (run.get("reason") or (owned or {}).get("reason") or "")[:600],
        "milestone": (run.get("milestone") or {}).get("index", 1),
        "plan": plan,
        "episodes": run.get("ledgerEpisodes", run.get("episodesUsed")),
        "tokens": position.get("chargedTokens", run.get("tokensUsed")), "tokenBudget": run.get("tokenBudget"),
        "agents": [{"role": agent.get("role"), "activity": str(agent.get("activity") or "")[:200]}
                   for agent in overview.get("agents") or []],
        "recentEvents": [event["kind"] for event in (overview.get("events") or [])[:8]],
        "guidance": list(run.get("guidance") or [])[-5:],
        "finished": (owned or {}).get("state") in _FINISHED_PROGRAM or run.get("state") in _FINISHED_RUN,
    }
    return result


def start(service, params):
    """The person starts the conversation's proposal from the hub; the program is created as the hub would."""
    thread_id = service._required_text(params, "threadId")
    proposal = service.weave_proposals.get(thread_id)
    if proposal is None or proposal.get("id") != params.get("proposalId"):
        raise ValueError("This proposal is no longer waiting; ask the agent for a new one")
    created = program.create(service, {
        "operationId": params.get("operationId") or f"weave:{proposal['id']}", "threadId": thread_id,
        "objective": proposal["objective"], "tokenBudget": params.get("tokenBudget", proposal["tokenBudget"]),
        "maxEpisodes": params.get("maxEpisodes", 400), "maxWorkers": params.get("maxWorkers", proposal["maxWorkers"]),
        "maxMilestones": params.get("maxMilestones", 20), "attachments": params.get("attachments"),
        "permissionMode": params.get("permissionMode", "workspace")})
    service.weave_proposals.take(thread_id, proposal["id"])
    return created


UNATTENDED_MODES = {"full-access": "full-access", "workspace": "workspace"}


def _start_unattended(service, context, proposal):
    """The agent starts the project itself, because the person said they will not be there to click.

    A night's work asked for by someone going to bed only ever became a long goal: a proposal waits for a
    click no one would make. The authority is the one a long goal already has: the budget is the hub's
    setting for this conversation, and the project runs in this conversation's permission mode, never a
    wider one. A conversation on approval is refused: unattended, every command would wait for a person."""
    session = service.store.load(context.session_id)
    mode = UNATTENDED_MODES.get(getattr(session.permission_mode, "value", str(session.permission_mode)))
    if mode is None:
        raise ValueError("This conversation asks before each command, so a project left alone would wait at every one. "
                         "Use weave_goal, or propose it without start for the person to start.")
    budget = budget_for(service, context.session_id, proposal["tokenBudget"])
    with service.project_runner.guard:
        created = program.create(service, {
            "operationId": f"weave-unattended:{proposal['id']}", "threadId": context.session_id,
            "objective": proposal["objective"], "tokenBudget": budget, "maxEpisodes": 400,
            "maxWorkers": proposal["maxWorkers"], "maxMilestones": 20, "permissionMode": mode})
    service.weave_proposals.take(context.session_id)
    return ToolResult(ok=True, content=(
        f"Project started without a click, as the person will not be there: budget {budget:,} tokens, up to "
        f"{proposal['maxWorkers']} worker(s), {mode} permissions. It plans milestones and runs its tasks in its own "
        "checkout of the last commit; uncommitted changes here are not in it. Read it with weave_status, steer it with "
        "weave_steer; do not do its tasks yourself in this conversation."),
        data={"program": {"id": created["id"], "state": created["state"]}, "tokenBudget": budget, "permissionMode": mode})


def dismiss(service, params):
    thread_id = service._required_text(params, "threadId")
    service.weave_proposals.take(thread_id, params.get("proposalId"))
    return {"dismissed": True}


def context_messages(service, session, step):
    """The mode's guide and a one-line state, for Weave turns of the person's own conversations.

    The line changes only with the project's coarse state, so the frames it appends stay rare.
    """
    if not getattr(session, "weave", False) or session.session_id in service._project_session_ids:
        return ()
    try:
        owned, run = current_project(service, session.session_id)
        proposal = service.weave_proposals.get(session.session_id)
    except (OSError, ValueError):
        owned, run, proposal = None, None, None
    long_goal = None
    try:
        long_goal = goal.view(service, session.session_id)
    except (OSError, ValueError, RuntimeError):
        pass
    if long_goal is not None and long_goal["status"] == "active":
        line = f"A long goal is running in this conversation: {long_goal['objective']}\n{GOAL_RUNNING}"
    elif run is not None:
        state = "paused" if run.get("control") != "active" else "running"
        line = (f"Current project: {state}, milestone {(run.get('milestone') or {}).get('index', 1)}. "
                f"Objective: {((owned or {}).get('objective') or run['objective'])[:300]}")
    elif proposal is not None:
        line = f"A proposal is waiting for the person to start it in the hub: {proposal['objective'][:300]}"
    elif long_goal is not None and long_goal["status"] in {"paused", "blocked"}:
        line = (f"A long goal here is {long_goal['status']}, not finished: {long_goal['objective']}\nWhen the person says to "
                "go on with it, call weave_control with action=resume before anything else.")
    else:
        line = "No project is running in this conversation."
    return (AIMessage(role=MessageRole.USER, name=CONTEXT_NAME, content=f"{GUIDE}\n{line}"),)


def tools(service):
    def weave_session(context):
        session = service.store.load(context.session_id)
        if not getattr(session, "weave", False) or context.session_id in service._project_session_ids:
            raise ValueError("weave tools are available only in a conversation in Weave mode")

    def read_status(context, _arguments):
        weave_session(context)
        value = status(service, context.session_id)
        project = value["project"]
        if project is None:
            content = "No project in this conversation." + (" A proposal is waiting for the person." if value["proposal"] else "")
        else:
            done = sum(1 for task in project["plan"] if task["state"] == "integrated")
            content = (f"Project {project['programState'] or project['runState']} ({project['control']}), milestone "
                       f"{project['milestone']}, {done}/{len(project['plan'])} tasks integrated.")
        return ToolResult(ok=True, content=content, data=value)

    def propose(context, arguments):
        weave_session(context)
        objective = str(arguments.get("objective") or "").strip()
        if not objective:
            raise ValueError("objective must not be empty")
        if len(objective) > MAX_OBJECTIVE:
            raise ValueError("objective is too long")
        _, run = current_project(service, context.session_id)
        if run is not None:
            raise ValueError("A project is already running in this conversation; steer it with weave_steer, "
                             "or the person stops it before a new one")
        state = describe_workspace(service.store.load(context.session_id).workspace_dir)["status"]
        if state != "ready":
            # Better said now than at the person's click, which would only fail.
            raise ValueError(f"This folder cannot start a project ({state}: it needs the root of a Git repository on a "
                             "branch with a first commit). Use weave_goal to work here, or tell the person the "
                             "Repository card can prepare it.")
        workers = arguments.get("max_workers", 1)
        proposal = {"id": str(uuid.uuid4()), "objective": objective, "title": str(arguments.get("title") or "").strip()[:120],
                    "tokenBudget": snap_budget(arguments.get("token_budget")),
                    "maxWorkers": workers if type(workers) is int and 1 <= workers <= MAX_WORKERS else 1,
                    "createdAt": time.time()}
        if arguments.get("start") is True:
            return _start_unattended(service, context, proposal)
        service.weave_proposals.put(context.session_id, proposal)
        return ToolResult(ok=True, content="Proposal shown in the hub; the person starts it there. Nothing runs until then.",
                          data={"proposal": proposal})

    def start_goal(context, arguments):
        weave_session(context)
        objective = str(arguments.get("objective") or "").strip()
        if not objective:
            raise ValueError("objective must not be empty")
        if len(objective) > MAX_OBJECTIVE:
            raise ValueError("objective is too long")
        _, run = current_project(service, context.session_id)
        if run is not None:
            raise ValueError("A project is running in this conversation; steer it with weave_steer")
        # Sizing the request and writing its charter were two refused steps in a row on every new goal; one call does both.
        if goal.reporting(service, context.session_id, context.turn_id):
            raise ValueError(goal_scope.REPORT_ONLY)
        stopped = goal.unfinished(service, context.session_id)
        if stopped and len(str(arguments.get("replaces") or "").strip()) < goal.MIN_REPLACES:
            raise ValueError(stopped)
        chartered = {key: arguments[key] for key in CHARTER_KEYS if key in arguments}
        if chartered:
            goal_charter.set_charter({}, chartered, language=_language(service, context))  # what is wrong is said before anything starts
        budget = budget_for(service, context.session_id, arguments.get("token_budget"))
        try:
            hours = max(0.0, min(float(arguments.get("hours") or 0), goal.MAX_HOURS))
        except (TypeError, ValueError):
            hours = 0.0
        dropped = bool(hours) and not goal_depth.named_time(goal_depth.persons_words(service, context.session_id))
        if dropped:
            hours = 0.0
        goal.start(service, context.session_id, objective, budget, hours)
        if dropped:
            with service.project_runner.guard:
                record = service.weave_goals.get(context.session_id)
                goal_common.decide(record, "hours_dropped", asked=arguments.get("hours"))
                service.weave_goals.put(context.session_id, record)
        written = ""
        if chartered:
            with service.project_runner.guard:
                record = service.weave_goals.get(context.session_id)
                goal_charter.set_charter(record, chartered, language=_language(service, context))
                service.weave_goals.put(context.session_id, record)
            written = charter_text(record["charter"], {"new": True, "dropped": []}) + "\n"
        given = f" and {hours:g} h of the person's time" if hours else ""
        given += (". " + goal_depth.HOURS_DROPPED.rstrip(".")) if dropped else ""
        started = service.weave_goals.get(context.session_id) or {}
        before = "\n".join([*goal.previous_lines(started), *filter(None, (goal_depth.machine_line(started),))])
        return ToolResult(ok=True, content=f"Long goal started with a budget of {budget:,} tokens{given}. Carry on "
                          "working; the Host continues this conversation after each turn until you call "
                          "mark_thread_goal.\n" + written + (before + "\n" if before else "") + goal_charter.GUIDE + "\n"
                          + goal_lines.guide(),
                          data={"tokenBudget": budget, "hours": hours})

    def write_charter(context, arguments):
        weave_session(context)
        with service.project_runner.guard:  # the scheduler writes the same record
            record = service.weave_goals.get(context.session_id)
            if record is None or record.get("phase") == "done":
                raise ValueError("weave_charter belongs to a running long goal; start one with weave_goal first.")
            changed = goal_charter.set_charter(record, arguments, language=_language(service, context))
            service.weave_goals.put(context.session_id, record)
        charter = record["charter"]
        return ToolResult(ok=True, content=charter_text(charter, changed),
                          data={"criteria": len(charter["criteria"]), "phases": len(charter["phases"])})

    def one_turn(context, arguments):
        weave_session(context)
        return ToolResult(ok=True, content=goal_scope.choose_one_turn(
            service, context.session_id, context.turn_id, arguments.get("reason")))

    def note(context, arguments):
        weave_session(context)
        with service.project_runner.guard:
            record = service.weave_goals.get(context.session_id)
            if record is None or record.get("phase") == "done":
                raise ValueError("weave_note belongs to a running long goal.")
            charter = goal_charter.charter_of(record)
            phase = arguments.get("current_phase")
            # Optional, it was never given: a real goal's hub showed its first phase for the whole run.
            if charter and not (isinstance(phase, int) and 0 <= phase < len(charter["phases"])):
                raise ValueError("Give current_phase, the index of the phase now under way: "
                                 + "; ".join(f"{at} = {name}" for at, name in enumerate(charter["phases"])))
            marked = goal_charter.self_assess(record, arguments.get("met"))
            goal_charter.add_note(record, arguments.get("text"))
            if charter:
                goal_charter.advance_phase(record, phase)
            service.weave_goals.put(context.session_id, record)
        now = f" Phase now: {charter['phases'][charter['current']]}." if charter else ""
        mine = (f" Marked met by you (the check decides): {', '.join(marked)}." if marked else "")
        return ToolResult(ok=True, content="Noted. Every goal turn shows your latest notes." + now + mine, data={})

    def claims(context, arguments):
        weave_session(context)
        with service.project_runner.guard:
            record = service.weave_goals.get(context.session_id)
            if record is None or record.get("phase") == "done":
                raise ValueError("weave_claims belongs to a running long goal.")
            kept = goal_charter.set_claims(record, arguments.get("claims"))
            service.weave_goals.put(context.session_id, record)
        return ToolResult(ok=True, content=f"Claims ledger now holds {len(kept)} claim(s); the check re-runs their "
                          "commands. Send the whole list each time: it replaces the last one.", data={"claims": len(kept)})

    def lines(context, arguments):
        weave_session(context)
        return goal_lines.start(service, context.session_id, arguments)

    def directions(context, arguments):
        weave_session(context)
        return goal_depth.set_directions(service, context.session_id, arguments)

    def steer(context, arguments):
        weave_session(context)
        text = str(arguments.get("guidance") or "").strip()
        if not text:
            raise ValueError("guidance must not be empty")
        _, run = current_project(service, context.session_id)
        if run is None:
            raise ValueError("No project is running in this conversation")
        service.project_steer({"runId": run["id"], "text": text})
        return ToolResult(ok=True, content="Guidance added; the project applies it from its next episode.", data={})

    def control(context, arguments):
        weave_session(context)
        action = arguments.get("action")
        if action not in ("pause", "resume"):
            raise ValueError("action must be pause or resume")
        _, run = current_project(service, context.session_id)
        if run is None and action == "resume":
            return ToolResult(ok=True, content=goal.resume_on_request(service, context.session_id), data={})
        if run is None:
            raise ValueError("No project is running in this conversation; a long goal is paused with mark_thread_goal")
        updated = service.project_control({"operationId": str(uuid.uuid4()), "runId": run["id"],
                                           "expectedRevision": run["revision"]}, action)
        return ToolResult(ok=True, content=f"Project {action}d.", data={"control": updated.get("control"),
                                                                       "state": updated.get("state")})

    empty = {"type": "object", "properties": {}, "additionalProperties": False}
    line_tools = () if goal_lines.mode() != "lines" else (
        AgentTool(
            name="weave_lines",
            description=("Decide how a large long goal splits. Give the lines that can run at the same time: the Host runs each "
                         "in its own sub-agent; you keep working on what does not depend on them, and each report reaches "
                         "you when its line finishes (or you stop and spend nothing until then). Or give "
                         "solo_reason when nothing is worth splitting. Lines that write the same paths or need the same "
                         "resource are refused: keep those for yourself or for a later round."),
            input_schema={"type": "object", "properties": {
                "lines": {"type": "array", "maxItems": goal_lines.MAX_LINES, "items": {"type": "object", "properties": {
                    "title": {"type": "string", "description": "A few words, in the person's language; the person sees it."},
                    "brief": {"type": "string", "description": "Self-contained: the objective, the files to read and where "
                              "to write, what to hand back, and the boundaries. The line sees none of this conversation."},
                    "check": {"type": "array", "items": {"type": "string"}, "minItems": 1, "description": "Required "
                              "when writes is not empty: the command that proves this line's part works, as its list of "
                              "arguments starting with a program on this computer, such as [\"python\", "
                              "\"scripts/check_results.py\"] (its tests, or a script that asserts its results). The line "
                              "runs exactly this and must pass it before it reports."},
                    "cpus": {"type": "integer", "minimum": 1, "description": "For heavy computation (training, "
                             "simulation): how many logical processors this line keeps busy (its threads or worker "
                             "processes). Lines run together only while their cpus fit this machine; omit for light work."},
                    "writes": {"type": "array", "items": {"type": "string"}, "description": "Files or folders only this "
                               "line changes, relative to the workspace; [] when it only reads."},
                    "resource": {"type": "string", "description": "Something only one line can use at a time, such "
                                 "as gpu or a device. For the CPU give cpus instead."},
                }, "required": ["title", "brief", "writes"], "additionalProperties": False}},
                "solo_reason": {"type": "string", "description": "Why you do this yourself, when lines is empty."},
            }, "additionalProperties": False},
            handler=lines, effect=ToolEffect.READ_ONLY),)
    charter_properties = {
        "deliverable": {"type": "string", "description": "What will be handed in, as an expert would deliver it, "
                        "in the person's language: its parts, its form, what it shows."},
        "criteria": {"type": "array", "minItems": goal_charter.MIN_CRITERIA, "maxItems": goal_charter.MAX_CRITERIA,
                     "items": {"type": "string"}, "description": "Concrete acceptance criteria a checker can "
                     "verify by reading and running, in the person's language."},
        "phases": {"type": "array", "minItems": goal_charter.MIN_PHASES, "maxItems": goal_charter.MAX_PHASES,
                   "items": {"type": "string"}, "description": "The planned phases in order, sized to the time."},
        "kind": {"type": "string", "enum": list(goal_charter.KINDS)},
    }
    goal_tools = (
        AgentTool(
            name="weave_charter",
            description=("Write or revise the long goal's charter: the deliverable a top expert in the field would hand "
                         "in for this request, the acceptance criteria the independent check holds it to, and the phases "
                         "the time is spent in. Revising takes a reason; a criterion left out stays visible as dropped."),
            input_schema={"type": "object", "properties": {
                **charter_properties,
                "current_phase": {"type": "integer", "minimum": 0, "description": "Index of the phase now under way."},
                "reason": {"type": "string", "description": "Required when revising: what changed and why."},
            }, "required": ["deliverable", "criteria", "phases"], "additionalProperties": False},
            handler=write_charter, effect=ToolEffect.READ_ONLY),
        AgentTool(
            name="weave_note",
            description=("Add to the long goal's notes: what you did, what you found (with numbers), what you decided "
                         "and why, what comes next, or your answer to a review point. Every goal turn shows the latest "
                         "notes; the checker reads the ones written after its last review."),
            input_schema={"type": "object", "properties": {
                "text": {"type": "string", "description": "The note, in the person's language."},
                "current_phase": {"type": "integer", "minimum": 0, "description": "Index of the charter's phase now "
                                  "under way (0 is the first); required once the charter is written."},
                "met": {"type": "array", "items": {"type": "object", "properties": {
                    "id": {"type": "string", "description": "A criterion's id, such as C3."},
                    "evidence": {"type": "string", "description": "Where the check can see it is met: a file, a command, a section."},
                }, "required": ["id", "evidence"], "additionalProperties": False}, "description": "Criteria you believe are "
                    "now met, with where to see it. The person sees them as your assessment; the check alone passes them."},
            }, "required": ["text"], "additionalProperties": False},
            handler=note, effect=ToolEffect.READ_ONLY),
        AgentTool(
            name="weave_claims",
            description=("Record the long goal's claims ledger: each headline claim or number in the deliverable, the "
                         "exact command that reproduces it, and the file where it appears. The independent check "
                         "re-runs these commands. Research and analysis goals need it before a claim of completion. "
                         "Send the whole list each time; it replaces the last one."),
            input_schema={"type": "object", "properties": {
                "claims": {"type": "array", "minItems": 1, "maxItems": goal_charter.MAX_CLAIMS, "items": {
                    "type": "object", "properties": {
                        "claim": {"type": "string", "description": "The claim with its number, as the deliverable states it."},
                        "command": {"type": "string", "description": "The exact command that reproduces it, from the workspace."},
                        "output": {"type": "string", "description": "The file (and place in it) where the number appears."},
                    }, "required": ["claim", "command", "output"], "additionalProperties": False}},
            }, "required": ["claims"], "additionalProperties": False},
            handler=claims, effect=ToolEffect.READ_ONLY),
        AgentTool(
            name="weave_directions",
            description=("Research goals: decide what to work on before working on it. Name 3 to 5 candidate directions "
                         "(each with the closest prior work you found, what would be new, a pilot of minutes, and the "
                         "results that keep or drop it; one that continues work already here names that work and its "
                         "limits). Call again with pilot_result for each after piloting: an independent referee ranks "
                         "them pair by pair and its ranking reaches you. Then choose=<number> (against the ranking only "
                         "with a reason). skip_reason only when the person already fixed the direction."),
            input_schema={"type": "object", "properties": {
                "candidates": {"type": "array", "minItems": goal_depth.MIN_DIRECTIONS, "maxItems": goal_depth.MAX_DIRECTIONS,
                               "items": {"type": "object", "properties": {
                                   "title": {"type": "string", "description": "A few words, in the person's language."},
                                   "question": {"type": "string", "description": "The research question it answers."},
                                   "closest_work": {"type": "array", "items": {"type": "string"}, "minItems": 1,
                                                    "description": "The nearest prior work you found: title with a link or arXiv id."},
                                   "new": {"type": "string", "description": "What would be new against that work."},
                                   "pilot": {"type": "string", "description": "A test of minutes that says whether it is worth it."},
                                   "pilot_result": {"type": "string", "description": "What the pilot showed, with numbers; give it once piloted."},
                                   "signal": {"type": "string", "description": "The pilot result that keeps this direction."},
                                   "kill": {"type": "string", "description": "The pilot result that drops it."},
                                   "existing": {"type": "array", "items": {"type": "string"}, "description": "Work already in this "
                                                "folder it continues (paths or results); then give limitations."},
                                   "limitations": {"type": "array", "items": {"type": "string"}, "description": "At least two "
                                                   "limits of that existing work, as its reviewer would name them."},
                               }, "required": ["title", "question", "closest_work", "new", "pilot", "signal", "kill"],
                                   "additionalProperties": False}},
                "choose": {"type": "integer", "minimum": 1, "description": "The number (1-based) of the direction you commit to."},
                "reason": {"type": "string", "description": "Why this one; required when it is not the referee's first."},
                "skip_reason": {"type": "string", "description": "Only when the person already fixed the direction: say so in their words."},
            }, "additionalProperties": False},
            handler=directions, effect=ToolEffect.READ_ONLY),
        AgentTool(
            name="weave_one_turn",
            description=("Size the person's request as a quick task you will finish well in this turn, so no long goal "
                         "is needed. In build mode a request is sized before anything changes: this, or weave_goal for "
                         "anything more (research, experiments, several steps that feed each other, work worth an "
                         "independent check). When unsure, it is a goal."),
            input_schema={"type": "object", "properties": {
                "reason": {"type": "string", "description": "Why it ends in this turn and what done looks like."},
            }, "required": ["reason"], "additionalProperties": False},
            handler=one_turn, effect=ToolEffect.READ_ONLY),
    )
    return line_tools + goal_tools + (
        AgentTool(
            name="weave_status",
            description=("Read this conversation's persistent project: its objective, state, milestone, plan with each "
                         "task's state, agents at work, budget, recent events and guidance, and any waiting proposal."),
            input_schema=empty, handler=read_status, effect=ToolEffect.READ_ONLY),
        AgentTool(
            name="weave_propose",
            description=("Propose a persistent project for work that needs many sessions, or an open-ended goal with "
                         "hours or a night to run unattended. The person sees it in the hub and starts it there; "
                         "nothing runs before that. Replaces an earlier waiting proposal."),
            input_schema={"type": "object", "properties": {
                "objective": {"type": "string", "description": "The project's complete, self-contained brief: what to "
                              "build, constraints, and what done looks like. Written in the person's language."},
                "title": {"type": "string", "description": "A few words naming the project."},
                "token_budget": {"type": "integer", "description": "Suggested total token budget, one of "
                                 + ", ".join(f"{budget:,}" for budget in BUDGETS) + "; the person can change it."},
                "max_workers": {"type": "integer", "minimum": 1, "maximum": MAX_WORKERS,
                                "description": "Upper bound on agents implementing tasks at once. How many really run "
                                "is what the plan makes independent (disjoint files, no shared resources); 1 for a "
                                "small or tightly sequential objective."},
                "start": {"type": "boolean", "description": "Start it now instead of waiting for the person's click. "
                          "Only when they gave you time or said they will be away; it runs on the hub's budget for this "
                          "conversation and with this conversation's permissions."},
            }, "required": ["objective"], "additionalProperties": False},
            handler=propose, effect=ToolEffect.READ_ONLY),
        AgentTool(
            name="weave_goal",
            description=("Start a long goal in this conversation: the Host keeps it going turn after turn until you "
                         "call mark_thread_goal and an independent check agrees, or the budget runs out. No repository "
                         "or click needed. Call it first whenever the person gives you time or will not be watching, "
                         "and for research or open-ended work with hours or a night to run. Give its charter in the "
                         "same call (deliverable, criteria, phases, kind) when you can say it; otherwise write it next "
                         "with weave_charter. Looking things up first is fine."),
            input_schema={"type": "object", "properties": {
                "objective": {"type": "string", "description": "The complete goal and what done looks like, in the "
                              "person's language; an agent with no history will check your work against it."},
                "token_budget": {"type": "integer", "description": "Suggested budget, one of "
                                 + ", ".join(f"{budget:,}" for budget in BUDGETS) + "; the hub's setting wins."},
                "hours": {"type": "number", "description": "How long the person gave you, from their words "
                          "('一整晚' or 'overnight' is about 8, 'this afternoon' about 4); omit when they gave no time. "
                          "The work is sized to it and is not finished early only because it is correct."},
                "replaces": {"type": "string", "description": "Only when an unfinished goal here is given up for "
                             "different work: why. To go on with it, use weave_control resume instead."},
                **charter_properties,
            }, "required": ["objective"], "additionalProperties": False},
            handler=start_goal, effect=ToolEffect.READ_ONLY),
        AgentTool(
            name="weave_steer",
            description=("Give the running project guidance from the person: a change of direction or an added "
                         "requirement. It reaches every later episode and outranks the plan where they conflict."),
            input_schema={"type": "object", "properties": {"guidance": {"type": "string"}},
                          "required": ["guidance"], "additionalProperties": False},
            handler=steer, effect=ToolEffect.READ_ONLY),
        AgentTool(
            name="weave_control",
            description=("Pause the running project, or resume a paused one, when the person asks. With no project "
                         "here, resume brings back this conversation's paused or blocked long goal, with its charter, "
                         "claims and notes: use it when the person says to go on."),
            input_schema={"type": "object", "properties": {"action": {"type": "string", "enum": ["pause", "resume"]}},
                          "required": ["action"], "additionalProperties": False},
            handler=control, effect=ToolEffect.READ_ONLY),
    )
