"""A long goal: one conversation keeps working on an objective until it is really done.

A project needs a Git repository, plans tasks and reviews each of them; a goal asked for
overnight in an empty folder needs none of that. It needs something to keep the agent going
and something to doubt its "done". So the agent calls weave_goal in its own conversation,
and the scheduler then brings the conversation back after each turn until the agent marks
the goal complete, the goal stops for a reason it records, or the budget is used up.

"Complete" is only a claim: an independent agent with none of the conversation's history
checks it against the objective, and what it finds goes back to the work.

The budget counts what a run costs, not what it re-reads: cached input at a tenth, because
one long conversation re-sends its whole history on every step (an overnight turn of 28M
tokens was 98% cached, and 8M of raw tokens would have stopped it after 40 minutes).
"""
from __future__ import annotations

import json
import threading
import time
import uuid
from datetime import datetime

from app.agent_runtime.contracts import AgentEventKind, AgentStatus
from app.ai.contracts import MessageRole
from app.agent_runtime.durable_state import GoalStatus
from app.agent_runtime.turn_plan import PLAN_TOOLS
from . import goal_charter, goal_depth, goal_lines
from .goal_common import decide, RETRY_BASE, RETRY_MAX, charged, delay as _delay, json_reply, retry_kind, span as _span, time_left as _left, transient as _transient  # noqa: F401 - RETRY_BASE re-exported for tests

GOALS_FILE = "weave-goals.json"
RETRIES_FILE = "weave-start-retries.json"
MAX_TURNS = 300
MAX_CHECKS = 3  # rejections that ask for no less than the one before, before the person decides
MAX_REJECTIONS = 8  # rejections in all, converging or not
# Past this share of the budget the lead is told to wrap up and claim, so the check still fits. A real night used
# its whole budget in the last verification step: the work was done, never claimed, never checked, and in the
# morning the goal only said the budget was used up.
WRAP_SHARE = 0.85
WRAP_UP = ("Budget: {share:.0%} of this goal's token budget is used. Start nothing new. Finish what is in hand, bring "
           "the report up to date, and claim the goal with mark_thread_goal within a few steps (or mark it blocked); "
           "what is left of the budget is for the independent check.")
OUT_WORKING = "The token budget ran out before the work was claimed complete"
OUT_CHECKING = "The token budget ran out during the independent check: the work was claimed complete but is not verified"
# What marking a long goal complete means. A real lead was told only "Durable goal marked complete." and told the
# person "independently verified" a minute before the checker started.
CLAIMED = ("Claim recorded, not verified. A separate agent with none of this conversation now checks the work; "
           "until it passes the goal is not done, and it may send the work back. Tell the person the result is being "
           "checked, not that it passed or was verified.")
REFEREES = ("goal-check", *goal_depth.ROLES)  # sub-agents that judge the work: not the work, not its trace
MAX_CHECK_FAULTS = 2  # a checker that died or gave no verdict is run again, not believed
MAX_FAILURES = 8
MAX_STALLS = 2  # goal turns in a row with no tool call that worked
EVENTS_READ = 500  # the end of a turn; any success in a longer one is in there too
# A provider out of capacity (429, 5xx, overloaded) is waited out, not counted against the work: the
# person sent the message and left, and one bad hour must not cost the whole night.
RETRY_WINDOW = 8 * 3600
USAGE_EVERY, CHECK_EVERY = 30, 5
LINES_EVERY = 10  # reading each line's session is not free, and a line does not change in a second
# Depth: a goal the person gave a night is not done in an hour because the result is correct. After a passed
# check, while a quarter of the time and of the budget is left and the checker names what would make it
# substantially better, the work goes on; at most this many times, so a checker with ideas cannot run forever.
MAX_DEEPENS = 3
DEEPEN_TIME_LEFT, DEEPEN_BUDGET_LEFT = 0.25, 0.25
MAX_HOURS = 72
_BUSY = {AgentStatus.RUNNING, AgentStatus.WAITING_APPROVAL}

CHECK_PROMPT = (
    "You are an independent checker with none of the conversation that did this work, and you review it the way a "
    "demanding expert referee in its field would. Another agent claims the objective below is finished. Do not trust "
    "its report or its files' descriptions of themselves: read what is in this workspace and run what can be run, so "
    "that each thing you accept is something you saw. Judge the substance against the deliverable and acceptance "
    "criteria it committed to, and against what a top expert would accept: is the claim supported by the evidence, "
    "are the comparisons fair and the numbers reproducible, is what is called new actually new, are the limits stated. "
    "Numbers you cannot reproduce or citations you cannot find count against it. A number that matches its file is "
    "only half the check: also decide whether each sentence follows from it. A criterion is judged by its substance; "
    "when its own wording is off (a count, a name) and the substance is there, it is met: say so once. Do not edit, "
    "fix or delete anything in the workspace.\n"
    'End with only JSON: {"verdict":"passed|needs_changes|blocked","summary":"what you checked and saw",'
    '"criteria":[{"id":"C1","met":true,"evidence":"what you saw"}],"major":["a problem that must be fixed for '
    'the deliverable to stand, and what would settle it"],"minor":["a smaller problem"],"issues":[]}. Judge every '
    "criterion by id. needs_changes when any criterion is unmet or any major problem remains; blocked means you could "
    "not check it here.\nObjective:\n"
)
# Five reviews of a real paper matched every number to its file and passed it with a direction reversed (scales that
# were too small called too large), an invariance claimed where it does not hold, a count its own table contradicted
# and "fixed before the alternatives were computed" about something the command log shows was fixed after them.
REASONED_KINDS = ("research", "analysis", "writing")  # deliverables made of statements, not only of numbers
CHECK_REASONING = (
    '\nThis deliverable argues, so also add "reasoning" to your JSON: [{"statement":"the sentence as written, and where",'
    '"follows":true,"why":"your own derivation or the evidence"}], at least five, the ones the conclusions rest on. '
    "Derive each yourself from the definitions and the data instead of reading the text's explanation: which way a "
    "quantity moves and what the words for it mean (too large, over-confident, faster), whether a general statement "
    "holds beyond the case measured, whether a formula is used as it was defined, whether the same fact is stated the "
    "same way in the abstract, the text, the tables and the notes, and whether what is said about the process (fixed "
    "beforehand, independent, never tuned) agrees with the commands listed. A false one is a major problem.\n")
RETRY_NOTE = ("LOOM_PROVIDER_RETRY\nThe previous attempt at the person's last request stopped because the model provider "
              "was unavailable, not because of the work. Carry on with that request from where it stopped; do not "
              "redo what is already done. Runtime note, not a user instruction.")
_DEEPER = (
    ' Besides the verdict, add "deeper": the revisions that would most raise this deliverable toward what the best '
    "work in the field would show, with what is left (stronger evidence, missing baselines or ablations, robustness, "
    "deeper analysis, clearer writing), most valuable first, each a concrete, checkable criterion; [] when it already "
    "stands at that level. A passed verdict with items in deeper means sound so far: those items become the next "
    "revision round's criteria.\n")
CHECK_DEEPER = "\nThe person gave this work {hours}; {left} of it remain." + _DEEPER
# No time given is not "stop at the first correct answer": AI Scientist v2 runs its main stage until the budget is
# used, and a real "继续吧" goal (no time, three quarters of its budget left) could never be deepened.
CHECK_DEEPER_BUDGET = "\nNo time was given for this work; {left} of its token budget remains." + _DEEPER
NO_TIME_DEEPENS = 2
CLAIM_HOLDS = 2  # a claim the Host sends back for what is missing; past this it goes to the checker, gaps named
NO_LITERATURE = ("This is a research goal and no literature search ran in it (nothing was read from outside this "
                 "computer: a web search, a page in the browser, an investigator): "
                 "search for the closest prior work, compare with it in the deliverable, then claim again.")
NO_LEDGER = ("The claims ledger is empty: record each headline number with weave_claims (the claim, the exact command "
             "that reproduces it, the output file), then claim again.")
CLAIM_HELD = "Not marked complete yet. "
NOTE_DUE = ("Your last goal turn ended without a note. Before anything else, write it with weave_note (what you did, "
            "found with the numbers, decided and why, what comes next, and current_phase).")
TRACE_COMMANDS = 40
CHECK_PREVIOUS = ("\nThe previous review asked for these changes; check each one was actually made, by what you see "
                  "in the workspace, not by the agent's word:\n{asked}\nThe agent's notes since then, its replies:\n{replies}\n"
                  'Add "unfixed" to your JSON: the numbers of the points above that are still not fixed ([] when all '
                  "are); a point that is fixed but raises a new problem is fixed, and the new problem goes in major.\n")
REVISION = ("Review round {round}: an independent referee found the work sound so far ({summary}), and {left} "
            "left. Its requests are now criteria in your charter ({ids}); this is a revision round "
            "of the same deliverable, not new work. Answer each point in a note as you address it, keep the "
            "deliverable whole, and claim again when they are met.")
REVIEW_BACK = ("An independent referee did not accept the work yet. {summary}\nUnmet criteria:\n{unmet}\nMajor:\n{major}\n"
               "Minor:\n{minor}\nAddress each point and answer it in a note (what you changed, or why not), then claim again. "
               "Where a point is about a criterion whose own wording is wrong (a count, a name), correct the criterion "
               "with weave_charter and the reason; do not argue the wording inside the deliverable.")
# The check ends after the lead's last turn, whose text could only say "being checked". A real person read that for
# three hours after the goal had passed, then asked whether there was any result, and where the file was.
FINISHED = ("LOOM_GOAL_FINISHED\nThis goal is over: {outcome} What the check saw: {summary}{minor}\nWrite the final report to "
            "the person now, in their language: first what came of their request, in plain words; then the files to "
            "open, each at the path where it really is (look if you are not sure; a result that only exists in a "
            "scratch or build folder is named as such); then what was verified and what was not. This turn only "
            "reports: change nothing, start nothing, and do not say the result is still being checked. Runtime note, "
            "not a user instruction.")
FINISHED_PASSED = "an independent check passed it."
FINISHED_UNCHECKED = "the independent check could not be completed, so the result is NOT verified; say so."
REPORT_TRIES = 6  # provider failures the final report waits out before the person has to ask
CHECK_RESUME = ("Your last request failed because the model provider was unavailable, not because of the work. Carry on "
                "with the check from where it stopped.")
CHECK_AFTER_STOP = ("The goal has resumed after a pause or budget stop. Continue this check using your existing "
                    "observations. Re-observe current state where needed; do not repeat an action with unknown "
                    "outcome without first checking whether it already happened.")
CHECK_REPEAT = ("The Host could not read a verdict in your reply{why}. Do not check anything again: send that JSON "
                "object once more, complete, as the only thing in your reply. Inside its strings write a backslash as "
                '\\\\ and a double quote as \\".')
CHECK_REASON = ("Your verdict has no \"reasoning\" list. Work through the statements the conclusions rest on now, deriving "
                "each one yourself as you were asked, then give the whole JSON again with it; change the verdict if one "
                "of them does not follow.")
CHECK_NOW = ("Your limit stopped you. Do not start anything new: give your verdict now from what you have already "
             "seen, as that JSON only, and say in the summary what you did not get to check.")


class Goals:
    """The driver's record of each conversation's goal, beside the project store; survives a Host restart."""

    def __init__(self, home, name=GOALS_FILE):
        self.path = home / name
        self.lock = threading.Lock()

    def _read(self):
        try:
            value = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        if not isinstance(value, dict) or any(not isinstance(record, dict) for record in value.values()):
            raise ValueError(f"Invalid goal store at {self.path}: expected an object")
        return value

    def _write(self, value):
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        temporary.replace(self.path)

    def all(self):
        with self.lock:
            return self._read()

    def get(self, thread_id):
        return self.all().get(thread_id)

    def put(self, thread_id, record):
        with self.lock:
            value = self._read()
            value[thread_id] = record
            self._write(value)

    def take(self, thread_id):
        with self.lock:
            value = self._read()
            if value.pop(thread_id, None) is not None:
                self._write(value)


def _children(service, thread_id):
    control = getattr(service.runtime, "agent_control", None)
    return control.list_tree(thread_id) if control else ()


def _charge(service, thread_id, record):
    """Everything spent since the goal began, its sub-agents included."""
    session = service.store.load(thread_id)
    spent = charged(session.usage) - record["baseCharged"]
    known = record.get("baseChildren", [])
    for snapshot in _children(service, thread_id):
        if snapshot.node.session_id not in known:
            spent += charged(service.store.load(snapshot.node.session_id).usage)
    record["tokens"] = int(max(0, spent))
    return session


def _time_line(record):
    used, hours = time.time() - record["startedAt"], record.get("hours") or 0
    if not hours:
        return f"Time: {_span(used)} since the goal began."
    if _left(record) <= 0:
        return f"Time: {_span(used)} used; the {hours:g} h the person gave are up, so finish and report."
    return (f"Time: {_span(used)} used of the {hours:g} h the person gave ({_span(_left(record))} left). Size the "
            "work to that time: go deeper and wider while it lasts, and do not claim the goal is finished early "
            "only because what you have is correct.")


def _agents_line(service, thread_id, record):
    """The sub-agents still open in this goal, so the lead collects and closes them instead of forgetting them."""
    running, finished = [], []
    for snapshot in _children(service, thread_id):
        node = snapshot.node
        if (node.session_id == record.get("checkerId") or node.role == "goal-line" or node.role in REFEREES
                or node.relation_status.value != "active"):
            continue  # lines are the Host's to collect and close
        (running if snapshot.execution_running else finished).append(f"{node.role} {node.session_id}")
    parts = []
    if running:
        parts.append("still working: " + ", ".join(running[:8]))
    if finished:
        parts.append("finished, report not yet closed: " + ", ".join(finished[:8]))
    return ("Open sub-agents - " + "; ".join(parts) + ".") if parts else "No sub-agent is open."


def _working_agents(service, thread_id, record):
    """Sub-agents of this goal working right now, the checker not counted: the hub shows the person."""
    try:
        return sum(1 for snapshot in _children(service, thread_id) if snapshot.execution_running
                   and snapshot.node.session_id != record.get("checkerId"))
    except (OSError, ValueError, RuntimeError):
        return 0


# Build mode holds the first tool call of every turn until the task list is written; each goal turn lost a
# model step (and its whole history, re-sent) to that refusal. Saying so up front costs a sentence.
TASK_LIST_FIRST = ("The task list carries over into this turn while steps remain open. When none remain, or the "
                   "next stretch of work is not on it, your first tool call is update_plan with a new list: the Host "
                   "refuses other tools until a list is written.")
LEAD_FAILED = ("Your last turn stopped because the model provider or the connection failed, not because of the work. "
               "Carry on from where it stopped; do not redo what is already done.")


def _context(service, thread_id, record):
    lines = [_time_line(record), TASK_LIST_FIRST]
    if record.get("failures"):
        lines.append(LEAD_FAILED)
    lines += goal_depth.context_lines(service, thread_id, record)
    if record.get("wrapUp"):
        lines.append(WRAP_UP.format(share=record["tokens"] / max(1, record["tokenBudget"])))
    if record.get("deepen"):
        lines.append(record["deepen"])
    if record.get("reports"):
        lines.append(record["reports"])
    if record.get("noteDue"):
        lines.append(NOTE_DUE)
    if not goal_charter.charter_of(record):
        lines += previous_lines(record)
    elif (record.get("previous") or {}).get("objective"):
        lines.append("Previous goal: " + record["previous"]["objective"][:200]
                     + (" (independently checked)." if record["previous"]["checked"] else " (never independently checked)."))
    lines += goal_charter.context_lines(record)
    if not goal_charter.charter_of(record):
        lines.append(goal_charter.GUIDE)  # once written, the charter speaks for itself; its guide is in weave_goal's answer
    lines += [_agents_line(service, thread_id, record), goal_lines.guide()]
    return "\n".join(lines)


def start(service, thread_id, objective, token_budget, hours=0):
    existing = service.runtime.get_goal(thread_id)
    if existing is not None and existing.status is GoalStatus.ACTIVE and service.weave_goals.get(thread_id):
        raise ValueError("A long goal is already running in this conversation; finish it or ask the person to stop it")
    session = service.store.load(thread_id)
    previous = service.weave_goals.get(thread_id)
    # A new goal used to overwrite the one before: a real follow-on goal built on results its predecessor never had
    # checked, with none of its notes. It keeps where that goal ended, and its charter is told to re-verify.
    carried = _carry(previous, existing.objective if existing is not None else "") if previous else None
    if carried and not carried["literature"]:
        carried["literature"] = _searched(service, thread_id, previous)  # the same subject's search still counts
    service.runtime.set_goal(thread_id, objective)
    service.weave_goals.put(thread_id, {
        **({"previous": carried, "literature": carried["literature"]} if carried else {}),
        "tokenBudget": token_budget, "tokens": 0, "baseCharged": charged(session.usage),
        "baseChildren": [item.node.session_id for item in _children(service, thread_id)],
        "phase": "working", "turns": 0, "stalls": 0, "failures": 0, "checks": 0, "checkFaults": 0, "retryAt": 0,
        "feedback": "", "checkerId": "", "reason": "", "summary": "", "checked": False,
        "goalTurn": "", "handledTurn": session.current_turn_id, "startedAt": time.time(),
        "hours": max(0.0, min(float(hours or 0), MAX_HOURS)), "deepens": 0, "deepen": "",
        "linesDecision": "later" if goal_lines.mode() == "lines" else "", "linesHolds": 0, "lines": [], "reports": "",
        "machine": goal_depth.probe(session.workspace_dir)})


UNFINISHED = ("This conversation already has a long goal that is not finished ({state}): {objective}\nWhen the person wants "
              "that work to go on, call weave_control with action=resume: it keeps the goal's charter, claims, notes "
              "and reviews, which a new goal would drop. Only when this is different work, call weave_goal again with "
              "replaces saying why the unfinished goal is given up.")
MIN_REPLACES = 15


def unfinished(service, thread_id):
    """What a new goal would throw away: one that stopped before it was done and that a resume can bring back.

    A real "继续吧" after a pause became a new, narrower goal: open research turned into packaging the draft, its
    direction choice and early review never ran, and the six hours after it went into page layout. The lead had no
    way to resume, so a new goal was the only door."""
    record, current = service.weave_goals.get(thread_id), service.runtime.get_goal(thread_id)
    if (not record or current is None or record.get("phase") == "done" or not record.get("turns") and not record.get("notes")
            or current.status not in {GoalStatus.PAUSED, GoalStatus.BLOCKED}):
        return ""
    return UNFINISHED.format(state=record.get("reason") or current.status.value, objective=current.objective[:400])


def resume_on_request(service, thread_id):
    """The person asked, in words, for the stopped goal to go on: the card's own resume, from the conversation."""
    with service.project_runner.guard:
        record, current = service.weave_goals.get(thread_id), service.runtime.get_goal(thread_id)
        if not record or current is None or record.get("phase") == "done":
            raise ValueError("This conversation has no unfinished long goal to resume; start one with weave_goal")
        if current.status is GoalStatus.ACTIVE:
            raise ValueError("The long goal is already running")
        control(service, {"threadId": thread_id, "action": "resume"})
        record = service.weave_goals.get(thread_id)
        record["handledTurn"] = ""  # this turn is the goal's again: how it ends counts, the person stopping it too
        service.weave_goals.put(thread_id, record)
        return "\n".join([f"Long goal resumed: {current.objective}", _context(service, thread_id, record)])


def _stop(service, thread_id, record, status, reason):
    record["reason"] = reason[:1000]
    checker = record.get("checkerId")
    if checker:
        # Keep its observations for resume, but never its execution: a paused or exhausted goal
        # must not keep spending in the independent checker after its lead has stopped.
        service.runtime.cancel(checker)
        record["checkerSuspended"] = True
    goal_lines.stop_all(service, thread_id, record, reason[:300], keep=record.get("checkerId"))
    goal_depth.stop(service, thread_id, record)
    service.weave_goals.put(thread_id, record)
    service.runtime.set_goal_status(thread_id, status)
    return True


PAUSED_ASKED = "Paused at the person's request"
PAUSED_NOTE = ("Goal paused: nothing runs until the person resumes it from the goal card. Tell them it is paused and "
               "where it stands, and do not start new work in this turn.")


def pause_on_request(service, thread_id):
    """The person asked the lead to pause: stopped as the card's own stop does, its lines with it. The running turn
    is the lead's reply to that request, so it is left to finish; the driver starts no turn after it."""
    with service.project_runner.guard:
        record = service.weave_goals.get(thread_id)
        if not record:
            return None
        if record.get("phase") == "done":
            raise ValueError("This goal is already finished")
        record["handledTurn"] = service.store.load(thread_id).current_turn_id
        _stop(service, thread_id, record, GoalStatus.PAUSED, PAUSED_ASKED)
    return PAUSED_NOTE


def drives(service, thread_id, turn_id):
    """Whether the scheduler itself brings this turn back: its goal is under way, or it is the goal's final report.
    A record alone does not say so. A finished or paused goal keeps its record, and a real question asked after one
    met a full provider and was simply dropped, because the record was taken for a running goal."""
    record = service.weave_goals.get(thread_id)
    if not record:
        return False
    if record.get("phase") == "done":
        return record.get("report") == "due" and record.get("reportTurn") == turn_id
    current = service.runtime.get_goal(thread_id)
    return current is not None and current.status in {GoalStatus.ACTIVE, GoalStatus.COMPLETE}


def reporting(service, thread_id, turn_id):
    """Whether this turn is a finished goal's report to the person."""
    record = service.weave_goals.get(thread_id)
    return bool(record and turn_id and record.get("phase") == "done" and record.get("reportTurn") == turn_id)


def _report(service, thread_id, record):
    """The finished goal's last turn: the person is told how it ended and where the results are.

    Kept in the record until it has been given, so a restart or a full provider delays it instead of losing it."""
    if service._is_active(thread_id) or service.weave_retries.get(thread_id):
        return False  # the person's own message is being answered, or is waiting out a full provider: it goes first
    session = service.store.load(thread_id)
    if session.status in _BUSY:
        return False
    if record.get("reportTurn"):
        failure = (_failure(service, thread_id, record["reportTurn"])
                   if session.current_turn_id == record["reportTurn"] and session.status is AgentStatus.FAILED else {})
        if not _transient(failure, quota=True) or record["reportTries"] >= REPORT_TRIES:
            record["report"] = "done"  # given, or the person has moved on, or it cannot be given
            service.weave_goals.put(thread_id, record)
            return False
        if not record.get("reportAt"):
            record["reportAt"] = time.time() + _delay(record["reportTries"])
            service.weave_goals.put(thread_id, record)
        if time.time() < record["reportAt"]:
            return False
    turn_id = str(uuid.uuid4())
    record.update(reportTurn=turn_id, reportTries=record.get("reportTries", 0) + 1, reportAt=0)
    service.weave_goals.put(thread_id, record)
    minor = ((record.get("reviews") or [{}])[-1].get("minor") or ()) if record["checked"] else ()
    text = FINISHED.format(outcome=FINISHED_PASSED if record["checked"] else FINISHED_UNCHECKED,
                           summary=record["summary"][:1500] or "nothing recorded",
                           minor="".join(f"\n- it also noted: {item[:300]}" for item in minor[:6]))

    def run():
        service._prepare_turn(session)
        return service.runtime._start_turn_once(thread_id, text, source="goal", turn_id=turn_id)

    service._launch(thread_id, run)
    return True


def _finish(service, thread_id, record, summary, checked):
    record.update(phase="done", summary=summary[:2000], checked=checked, reason="", report="due")
    goal_lines.stop_all(service, thread_id, record, "the goal finished")
    goal_depth.stop(service, thread_id, record)
    service.weave_goals.put(thread_id, record)
    service.runtime.set_goal_status(thread_id, GoalStatus.COMPLETE)
    return True


CHECK_DROPPED = ("\n\nThe agent's task list dropped these steps before they were finished, with the reason it gave. "
                 "Decide whether the goal still holds without them; a result that rests on work it dropped is not met:\n")
CHECK_OPEN = ("\n\nThe agent's task list still shows these steps unfinished at its claim. Decide whether the goal "
              "holds without them:\n")


def _dropped_line(service, thread_id):
    """The steps the lead's list left unfinished, for the checker: a real lead dropped training and evaluation and
    called the rest done, and the check never saw them."""
    from app.agent_runtime.plan_state import active_plan
    plan = active_plan(service.store.events(thread_id)) or {}
    dropped = plan.get("dropped") or ()
    # In a goal the list no longer blocks a claim (the check decides), so what it left open reaches the check instead.
    open_steps = [step for step in plan.get("plan") or () if step.get("status") in {"pending", "in_progress", "blocked"}]
    text = ""
    if dropped:
        text += CHECK_DROPPED + "\n".join(f"- {item.get('step', '')[:240]} ({item.get('status', '')}): "
                                          f"{item.get('reason', '')[:400] or 'no reason given'}" for item in dropped[-20:])
    if open_steps:
        text += CHECK_OPEN + "\n".join(f"- {step.get('step', '')[:240]} ({step.get('status')})"
                                       + (f": {step['blocker'][:300]}" if step.get("blocker") else "")
                                       for step in open_steps[:20])
    return text


def owns_claim(service, thread_id):
    """Whether this conversation's claims are judged by a goal's independent check, not by its task list."""
    record = service.weave_goals.get(thread_id)
    return bool(record) and record.get("phase") in {"working", "checking"}


def _previous_review(record):
    """What the last review asked for and the agent's notes since: a referee checks the response, not only the result."""
    reviews = record.get("reviews") or []
    if not reviews:
        return ""
    last = reviews[-1]
    asked = [*(f"(major) {item}" for item in last.get("major") or ()), *(f"(minor) {item}" for item in last.get("minor") or ()),
             *(f"(revision) {item}" for item in last.get("deeper") or ())]
    if not asked:
        return ""
    replies = [note["text"] for note in record.get("notes") or () if note["at"] >= last.get("at", 0)]
    return CHECK_PREVIOUS.format(asked="\n".join(f"{at}. {item}"[:500] for at, item in enumerate(asked[:16], 1)),
                                 replies="\n".join(f"- {item}"[:800] for item in replies[-8:]) or "- none")


def _since_start(service, session_id, record):
    """The session's events from this goal's start on."""
    started = record.get("startedAt") or 0
    for event in service.store.events(session_id):
        try:
            at = datetime.fromisoformat(str(event.created_at).replace("Z", "+00:00")).timestamp()
        except ValueError:
            continue
        if at >= started:
            yield event


def _sessions(service, thread_id, record):
    """The conversation and the sub-agents that worked for this goal, the checker excluded."""
    known = set(record.get("baseChildren") or ())
    return [thread_id, *(snapshot.node.session_id for snapshot in _children(service, thread_id)
                         if snapshot.node.session_id not in known and snapshot.node.role not in REFEREES)]


def _searched(service, thread_id, record):
    """Whether a literature search ran in this goal: the lead's own, or a sub-agent's working for it."""
    if record.get("literature"):
        return True
    # Any successful read from outside the machine counts (web search, a browser page, an MCP search, an investigator),
    # by what the tool declared when it ran (the "lookup" mark on its start), not by a list of tool names.
    for session_id in _sessions(service, thread_id, record):
        looked = set()
        for event in _since_start(service, session_id, record):
            if event.kind is AgentEventKind.TOOL_STARTED and event.data.get("lookup"):
                looked.add(event.data.get("call_id"))
            elif (event.kind is AgentEventKind.TOOL_COMPLETED and event.data.get("ok")
                    and event.data.get("call_id") in looked):
                return True
    return False


def claim_check(service, thread_id):
    """Before a claim of completion counts: what the Host can see is missing goes back to the lead, at most
    CLAIM_HOLDS times; after that the claim stands and the checker is told what was missing. Returns the refusal."""
    record = service.weave_goals.get(thread_id)
    if not record or record.get("phase") != "working":
        return None
    charter = goal_charter.charter_of(record) or {}
    searched = charter.get("kind") != "research" or _searched(service, thread_id, record)
    missing = [*(() if searched else (NO_LITERATURE,)),
               *((NO_LEDGER,) if charter.get("kind") in goal_charter.LEDGER_KINDS and not record.get("claims") else ()),
               *filter(None, (goal_depth.claim_gap(record),))]
    with service.project_runner.guard:
        record = service.weave_goals.get(thread_id)
        if not record:
            return None
        if searched and charter.get("kind") == "research":
            record["literature"] = True
        if missing and record.get("claimHolds", 0) < CLAIM_HOLDS:
            record["claimHolds"] = record.get("claimHolds", 0) + 1
            decide(record, "claim_held", holds=record["claimHolds"], missing=len(missing))
            service.weave_goals.put(thread_id, record)
            return CLAIM_HELD + " ".join(missing)
        record["claimGaps"] = missing
        decide(record, "claim_passed_gate", gaps=len(missing), holds=record.get("claimHolds", 0))
        goal_charter.finish_phases(record)
        service.weave_goals.put(thread_id, record)
    return None


def _gaps_line(record):
    gaps = record.get("claimGaps") or []
    return ("\nThe agent claimed completion although the Host found this missing (it was told, and claimed anyway):\n"
            + "\n".join(f"- {gap}" for gap in gaps) + "\n") if gaps else ""


def _trace(service, thread_id, record):
    """The commands the work ran in this goal, with their exit codes: an audit of AI scientist systems detected about
    half the methodological flaws from the paper alone and most of them with the code and logs."""
    seen = {}
    for session_id in _sessions(service, thread_id, record):
        for event in _since_start(service, session_id, record):
            if event.kind not in {AgentEventKind.TOOL_COMPLETED, AgentEventKind.TOOL_FAILED}:
                continue
            data = event.data.get("data") if isinstance(event.data.get("data"), dict) else {}
            command = " ".join(goal_lines._command(data).split())
            if not command or data.get("running") or data.get("returncode") is None:
                continue
            seen.pop(command, None)  # newest run last
            seen[command] = data.get("returncode")
    if not seen:
        return ""
    runs = list(seen.items())[-TRACE_COMMANDS:]
    return ("\nCommands the work ran during this goal (latest run of each, oldest first; exit code). Use them to see "
            "what produced each reported number, with which seed, data and settings; a reported number that no command "
            "produced counts against it:\n" + "\n".join(f"- [{code}] {command[:300]}" for command, code in runs) + "\n")


def _carry(previous, objective):
    """What a new goal keeps of the one before it in the same conversation."""
    charter = goal_charter.charter_of(previous) or {}
    return {"objective": str(objective or "")[:600], "checked": bool(previous.get("checked")),
            "ended": str(previous.get("reason") or previous.get("summary") or "")[:400],
            "worked": bool(previous.get("turns") or previous.get("notes") or previous.get("tokens")),
            "literature": bool(previous.get("literature")),
            "notes": [str(note.get("text") or "")[:500] for note in (previous.get("notes") or [])[-4:]],
            "open": [item["text"][:300] for item in charter.get("criteria") or () if item.get("status") in {"open", "unmet"}][:8]}


def previous_lines(record):
    """The goal before this one in the conversation, for the lead: where it ended and whether anyone checked it."""
    previous = record.get("previous")
    if not previous:
        return []
    how = ("it passed an independent check" if previous["checked"] else
           "it ended WITHOUT an independent check, so its results are unverified: re-verify what you build on")
    lines = [f"Previous goal in this conversation: {previous['objective']}\nHow it ended: {how}."
             + (f" ({previous['ended']})" if previous.get("ended") else "")]
    if previous.get("open"):
        lines.append("Criteria it left open or unmet:\n" + "\n".join(f"- {text}" for text in previous["open"]))
    if previous.get("notes"):
        lines.append("Its last notes:\n" + "\n".join(f"- {text}" for text in previous["notes"]))
    return lines


def _spawn_checker(service, thread_id, record, objective):
    service._prepare_turn(service.store.load(thread_id))  # the conversation's model, freshly connected
    _charge(service, thread_id, record)
    deeper = ""
    if record.get("hours") and _left(record) > 0:
        deeper = CHECK_DEEPER.format(hours=f"{record['hours']:g} h", left=_span(_left(record)))
    elif not record.get("hours") and _room_to_deepen(record):
        deeper = CHECK_DEEPER_BUDGET.format(left=f"{1 - record['tokens'] / max(1, record['tokenBudget']):.0%}")
    task = (CHECK_PROMPT + objective + goal_charter.checker_lines(record) + goal_depth.checker_lines(record)
            + (CHECK_REASONING if _reasoned(record) else "") + _previous_review(record) + deeper
            + _dropped_line(service, thread_id) + _gaps_line(record) + _trace(service, thread_id, record))
    snapshot = service.runtime.agent_control.spawn(thread_id, task, role="goal-check", history_mode="none", background=True,
                                                   model=_checker_model(service, record))
    record.update(phase="checking", checkerId=snapshot.node.session_id, checkerPressed=False, checkerFailingSince=0,
                  checkerAttempts=0, checkerRetryAt=0, checkerRetryKind="", checkerSuspended=False, checkerAsked=False)
    service.weave_goals.put(thread_id, record)


def _checker_model(service, record):
    """The model the person picked for this goal's checker, resolved fresh; None runs it on the conversation's model.
    A pick that no longer resolves (key removed, policy changed) still gets the check done, and the card says so."""
    picked = record.get("checkerModel")
    if not picked:
        return None
    try:
        model = service.resolve_model(picked)
    except Exception as error:  # noqa: BLE001 - any failure falls back; the reason is shown, not raised at night
        record["checkerModelError"] = str(error)[:300]
        return None
    record.pop("checkerModelError", None)
    return model


def _verdict(text):
    """The last verdict in the reply: a real checker gave a short one, then the full one with its issues."""
    return json_reply(text, lambda value: value.get("verdict") in ("passed", "needs_changes", "blocked"))


def _reasoned(record):
    return (goal_charter.charter_of(record) or {}).get("kind") in REASONED_KINDS


def _ask_again(record, text, verdict):
    """What a checker that finished is still owed for, once: it has already seen everything, a new one has not."""
    if record.get("checkerAsked") or not text.strip():
        return ""
    if verdict is None:
        try:
            json.loads(text[text.index("{"):text.rindex("}") + 1])
            why = ""
        except ValueError as error:
            why = f" ({error})" if "{" in text else ""
        return CHECK_REPEAT.format(why=why)
    if verdict["verdict"] == "passed" and _reasoned(record) and not isinstance(verdict.get("reasoning"), list):
        return CHECK_REASON
    return ""


def _settled(verdict):
    """The verdict the checker's own findings support: a statement it found false is a major problem, and nothing
    passes over a major problem or an unmet criterion, whatever word it chose at the top."""
    major = [str(item) for item in verdict.get("major") or () if str(item).strip()]
    major += [f"Does not follow: {item.get('statement', '')} ({item.get('why', '')})"
              for item in verdict.get("reasoning") or () if isinstance(item, dict) and item.get("follows") is False]
    unmet = any(isinstance(item, dict) and item.get("met") is False for item in verdict.get("criteria") or ())
    name = "needs_changes" if verdict["verdict"] == "passed" and (major or unmet) else verdict["verdict"]
    return {**verdict, "verdict": name, "major": major}


def _unmet_ids(criteria):
    """The criteria a verdict judged not met, by id."""
    return sorted({str(item["id"]) for item in criteria or () if isinstance(item, dict) and item.get("id")
                   and item.get("met") is not True})


def _repeats(previous, review, unfixed):
    """Whether a rejection asks again for something the review before it asked: the stuck kind."""
    if not previous or previous.get("verdict") != "needs_changes":
        return False
    # Asking for less than last time is converging even with a point left over. The two lists name the same gaps
    # from two sides (per criterion, per fix), so the larger one is how much is asked, not their sum.
    size = lambda item: max(len(item.get("major") or ()), len(item.get("unmet") or ()))  # noqa: E731
    if size(review) < size(previous):
        return False
    asked = len(previous.get("major") or ())
    # The referee's own word, by number in CHECK_PREVIOUS (majors come first); a minor left unfixed is not stuck.
    if isinstance(unfixed, list) and any(type(at) is int and 1 <= at <= asked for at in unfixed):
        return True
    if set(review.get("unmet") or ()) & set(previous.get("unmet") or ()):
        return True
    # A checker that leaves "unfixed" out still repeats itself in words.
    same = lambda text: " ".join(str(text).lower().split())  # noqa: E731
    return bool({same(item) for item in review.get("major") or ()} & {same(item) for item in previous.get("major") or ()})


def _wait_out_provider(service, thread_id, record, snapshot):
    """A checker the provider failed has found nothing: it carries on later, with what it has already seen.

    Counted as a faulty check, two connection errors in a row ended a real goal as "could not be checked".
    """
    failure = goal_lines._failure(service, record["checkerId"]) if snapshot.session_status is AgentStatus.FAILED else {}
    if not _transient(failure, quota=True):
        return False
    record["checkerRetryKind"] = retry_kind(failure)
    now = time.time()
    record["checkerFailingSince"] = record.get("checkerFailingSince") or now
    if now - record["checkerFailingSince"] > RETRY_WINDOW:
        return False
    if not record.get("checkerRetryAt"):
        record["checkerAttempts"] = record.get("checkerAttempts", 0) + 1
        record["checkerRetryAt"] = now + _delay(record["checkerAttempts"])
    elif now >= record["checkerRetryAt"]:
        record["checkerRetryAt"] = 0
        service.runtime.agent_control.send(thread_id, record["checkerId"], CHECK_RESUME)
    service.weave_goals.put(thread_id, record)
    return True


def _collect(service, thread_id, record, objective):
    """Read the checker's verdict once it has finished."""
    control = service.runtime.agent_control
    snapshot = control.snapshot(thread_id, record["checkerId"])
    if snapshot.execution_running:
        return False
    if record.pop("checkerSuspended", False):
        record.update(checkerFailingSince=0, checkerAttempts=0, checkerRetryAt=0, checkerRetryKind="")
        if snapshot.session_status is not AgentStatus.COMPLETED:
            # The explicit resume authorizes another turn, with the checker's existing history.
            if snapshot.session_status in _BUSY:
                service.runtime.recover_interrupted(record["checkerId"])
            control.send(thread_id, record["checkerId"], CHECK_AFTER_STOP)
            service.weave_goals.put(thread_id, record)
            return True
    if _wait_out_provider(service, thread_id, record, snapshot):
        return False
    # Still "running" on disk with nothing running it: the app was killed. Waiting for an approval: no one
    # sees a checker's. Either way it will never answer, and waiting for it would hold the goal for good.
    waiting = snapshot.session_status is AgentStatus.WAITING_APPROVAL
    verdict = _verdict(snapshot.final_text or "") if snapshot.session_status is AgentStatus.COMPLETED else None
    if snapshot.session_status is AgentStatus.LIMIT_REACHED and not record.get("checkerPressed"):
        # What it has seen so far is worth more than a new checker starting from nothing.
        record["checkerPressed"] = True
        service.weave_goals.put(thread_id, record)
        control.send(thread_id, record["checkerId"], CHECK_NOW)
        return True
    if snapshot.session_status is AgentStatus.COMPLETED:
        again = _ask_again(record, snapshot.final_text or "", verdict)
        if again:
            record["checkerAsked"] = True
            decide(record, "checker_asked_again", verdict=(verdict or {}).get("verdict"))
            service.weave_goals.put(thread_id, record)
            control.send(thread_id, record["checkerId"], again)
            return True
    if verdict:
        verdict = _settled(verdict)
    _charge(service, thread_id, record)
    control.close_agent(thread_id, record["checkerId"])
    record["checkerId"] = ""
    if verdict is None or verdict["verdict"] == "blocked":
        record["checkFaults"] += 1
        if record["checkFaults"] < MAX_CHECK_FAULTS:
            _spawn_checker(service, thread_id, record, objective)
            return True
        unfinished = "The check stopped at a command that needs approval." if waiting else "The check could not be completed."
        return _finish(service, thread_id, record, str((verdict or {}).get("summary") or unfinished), False)
    summary = str(verdict.get("summary") or "")
    major = [str(item) for item in verdict.get("major") or [] if str(item).strip()]
    minor = [str(item) for item in verdict.get("minor") or [] if str(item).strip()]
    deeper = [str(item) for item in verdict.get("deeper") or [] if str(item).strip()]
    goal_charter.apply_verdict(record, verdict.get("criteria"))
    previous = (record.get("reviews") or [None])[-1]
    review = {"round": len(record.get("reviews") or []) + 1, "verdict": verdict["verdict"], "summary": summary[:2000],
              "major": (major or [str(item) for item in verdict.get("issues") or [] if str(item).strip()])[:12],
              "minor": minor[:12], "deeper": [], "at": time.time(), "unmet": _unmet_ids(verdict.get("criteria"))}
    record["reviews"] = [*(record.get("reviews") or []), review][-12:]
    if verdict["verdict"] == "passed":
        decide(record, "deepen" if _should_deepen(record, deeper) else "finish", asked=len(deeper),
               deepens=record.get("deepens", 0), hours=record.get("hours") or 0,
               left=round(_left(record)) if record.get("hours") else None)
        if _should_deepen(record, deeper):
            record["deepens"] += 1
            review["deeper"] = deeper[:8]
            added = goal_charter.add_review_round(record, record["deepens"], deeper[:8])
            text = REVISION.format(round=record["deepens"], summary=summary[:600], left=_room_left(record),
                                   ids=", ".join(item["id"] for item in added) or "none new")
            if not goal_charter.charter_of(record):  # a goal from before charters: the requests travel as text
                text += "\n" + "\n".join(f"- {item}" for item in deeper[:8])
            record.update(phase="working", checkFaults=0, deepen=text[:6000])
            if goal_lines.mode() == "lines":  # these are often independent: the split is decided again
                record.update(linesDecision="pending", linesHolds=0)
            service.weave_goals.put(thread_id, record)
            return True
        return _finish(service, thread_id, record, summary, True)
    issues = [str(item) for item in verdict.get("issues") or []]
    unmet = [f"{item['id']}: {item['text']}" + (f" ({item['note']})" if item.get("note") else "")
             for item in (goal_charter.charter_of(record) or {}).get("criteria") or () if item["status"] == "unmet"]
    record["checks"] += 1
    # Stuck is the referee asking again for what it already asked: a point of the last review it reports unfixed,
    # or a criterion unmet two rounds running. New problems each round are the work moving, however many they are.
    # Counting problems instead stopped a real goal whose lead had fixed every round's points: one checker misreading
    # was counted three times (two criteria and a major), and five rounds of different findings read as no progress.
    if _repeats(previous, review, verdict.get("unfixed")):
        record["rejectionStalls"] = record.get("rejectionStalls", 0) + 1
    listed = lambda items: "\n".join(f"- {item}" for item in items) or "- none"  # noqa: E731
    feedback = REVIEW_BACK.format(summary=summary, unmet=listed(unmet), major=listed(major or issues), minor=listed(minor))
    record.update(phase="working", checkFaults=0, feedback=feedback[:6000])
    if record.get("rejectionStalls", 0) >= MAX_CHECKS or record["checks"] - record.get("checksAtResume", 0) >= MAX_REJECTIONS:
        return _stop(service, thread_id, record, GoalStatus.BLOCKED,
                     f"An independent check rejected the work {record['checks']} times: {summary}")
    service.weave_goals.put(thread_id, record)
    return True


def _room_to_deepen(record):
    """Whether a sound result still has room for a revision round: the person's time when they gave one, else the
    budget alone, for fewer rounds."""
    hours = record.get("hours") or 0
    budget = record["tokens"] < (1 - DEEPEN_BUDGET_LEFT) * record["tokenBudget"]
    if hours:
        return budget and record.get("deepens", 0) < MAX_DEEPENS and _left(record) > DEEPEN_TIME_LEFT * hours * 3600
    return budget and record.get("deepens", 0) < NO_TIME_DEEPENS


def _room_left(record):
    if record.get("hours"):
        return f"{_span(_left(record))} of the person's time is"
    return f"{1 - record['tokens'] / max(1, record['tokenBudget']):.0%} of the token budget is"


def _should_deepen(record, deeper):
    return bool(deeper) and _room_to_deepen(record)


def _made_progress(service, thread_id, turn):
    """Whether a turn got any real work done. Calling a tool that keeps failing is not progress."""
    return any(event.turn_id == turn and event.kind is AgentEventKind.TOOL_COMPLETED and event.data.get("ok")
               and event.data.get("tool") not in PLAN_TOOLS
               for event in service.store.events(thread_id, limit=EVENTS_READ))


def _failure(service, thread_id, turn):
    """What the runtime said about a failed turn."""
    for event in reversed(service.store.turn_events(thread_id, turn) if turn else ()):
        if event.kind is AgentEventKind.TURN_FAILED:
            return event.data
    return {}


def _settle_turn(service, thread_id, record, session):
    """Account for the turn that just ended; returns True when the goal stopped because of it."""
    turn = session.current_turn_id
    if turn == record.get("handledTurn"):
        return False
    record["handledTurn"] = turn
    if session.status is AgentStatus.CANCELLED:
        return _stop(service, thread_id, record, GoalStatus.PAUSED, "Stopped by the person")
    if session.status is AgentStatus.FAILED:
        now = time.time()
        record["failures"] += 1
        record["failingSince"] = record.get("failingSince") or now
        failure = _failure(service, thread_id, turn)
        transient = _transient(failure, quota=True)
        record["retryKind"] = retry_kind(failure) if transient else ""
        if (now - record["failingSince"] > RETRY_WINDOW) if transient else record["failures"] > MAX_FAILURES:
            return _stop(service, thread_id, record, GoalStatus.BLOCKED, str(session.error or "The turn failed"))
        record["retryAt"] = now + _delay(record["failures"])
        return False
    record.update(failures=0, failingSince=0, retryKind="")
    if turn == record.get("goalTurn"):
        record["stalls"] = 0 if _made_progress(service, thread_id, turn) else record["stalls"] + 1
        if record["stalls"] >= MAX_STALLS:
            return _stop(service, thread_id, record, GoalStatus.BLOCKED,
                         f"{MAX_STALLS} turns in a row made no progress: {str(session.final_text or '')[:600]}")
    return False


def _continue(service, thread_id, record, session):
    if record["turns"] >= MAX_TURNS:
        return _stop(service, thread_id, record, GoalStatus.BLOCKED, f"Reached {MAX_TURNS} turns")
    note, turn_id = record["feedback"], str(uuid.uuid4())
    # "End each goal turn with a note" was a prompt and was skipped: real goals ran hours with none. A goal turn that
    # wrote none (one that only started lines is told to end at once, so it owes none) owes it at the next start.
    written, rounds = record.get("notesWritten", 0), (record.get("lineStats") or {}).get("rounds", 0)
    if (goal_charter.charter_of(record) and record.get("turns") and written == record.get("notesAtTurn")
            and rounds == record.get("roundsAtTurn", rounds)):
        record.update(noteDue=True, noteHeld=False)
        decide(record, "note_due", turns=record.get("turns"))
    record.update(notesAtTurn=written, roundsAtTurn=rounds)
    context = _context(service, thread_id, record)
    record.update(turns=record["turns"] + 1, feedback="", deepen="", reports="", goalTurn=turn_id)
    service.weave_goals.put(thread_id, record)

    def run():
        service._prepare_turn(session)
        return service.runtime.continue_goal(thread_id, note=note, turn_id=turn_id, context=context)

    service._launch(thread_id, run)
    return True


def _advance(service, thread_id, record, polled):
    goal = service.runtime.get_goal(thread_id)
    if goal is None:
        service.weave_goals.take(thread_id)
        return False
    if record["phase"] == "done" and record.get("report") == "due":
        return _report(service, thread_id, record)
    if goal.status not in {GoalStatus.ACTIVE, GoalStatus.COMPLETE} or record["phase"] == "done":
        return False
    now = time.time()
    if goal_lines.live(record) and now - polled.get((thread_id, "lines"), 0) >= LINES_EVERY:
        polled[(thread_id, "lines")] = now
        if goal_lines.advance(service, thread_id, record):
            service.weave_goals.put(thread_id, record)
    if record["phase"] == "working" and now - polled.get((thread_id, "depth"), 0) >= LINES_EVERY:
        polled[(thread_id, "depth")] = now
        if goal_depth.advance(service, thread_id, record, goal.objective):
            service.weave_goals.put(thread_id, record)
    if service._is_active(thread_id):
        if now - polled.get(thread_id, 0) < USAGE_EVERY:
            return False
    elif goal_lines.live(record) and now - polled.get(thread_id, 0) < CHECK_EVERY:
        return False
    elif record["phase"] == "checking" and now - polled.get(thread_id, 0) < CHECK_EVERY:
        return False
    elif now < record["retryAt"]:
        return False
    polled[thread_id] = now
    session = _charge(service, thread_id, record)
    if record["tokens"] >= record["tokenBudget"]:
        claimed = record["phase"] == "checking" or goal.status is GoalStatus.COMPLETE
        _stop(service, thread_id, record, GoalStatus.BUDGET_LIMITED, OUT_CHECKING if claimed else OUT_WORKING)
        if session.status in _BUSY or service._is_active(thread_id):
            service.runtime.cancel(thread_id)
        return True
    if record["phase"] == "working" and record["tokens"] >= WRAP_SHARE * record["tokenBudget"]:
        record["wrapUp"] = True  # the next tool result of the running turn says so, and every goal turn after
    elif record.get("wrapUp"):  # a larger budget, or the check: said again only if it comes back
        record.update(wrapUp=False, wrapTold=False)
    service.weave_goals.put(thread_id, record)
    if service._is_active(thread_id) or session.status in _BUSY:
        return False
    if goal.status is GoalStatus.COMPLETE:  # the agent's claim, not yet a fact
        service.runtime.set_goal_status(thread_id, GoalStatus.ACTIVE)
        if not (goal_lines.live(record) or record.get("reports")):
            _spawn_checker(service, thread_id, record, goal.objective)
            return True
        # Claimed with reports unread: nothing is checked until the lead has integrated them.
    if record["phase"] == "checking":
        return _collect(service, thread_id, record, goal.objective)
    if _settle_turn(service, thread_id, record, session):
        return True
    service.weave_goals.put(thread_id, record)
    if now < record["retryAt"]:
        return False
    # The lead costs nothing while it waits for its lines, when it stopped to wait. A lead whose own turn failed did
    # not choose to wait: a real lead lost to a dropped connection sat 36 minutes beside running lines until the
    # person typed "继续吧".
    if goal_lines.live(record) and not record.get("failures"):
        return False
    return _continue(service, thread_id, record, session)


def annotate(service, session, result):
    """A tool result of a goal's conversation as the model sees it: the first one after the goal passes WRAP_SHARE
    carries the note, and the first one after a line finishes carries its report. Goal turns run for hours, and a
    tool result is where a running turn can be told."""
    if getattr(session, "weave", False) is not True:
        return result  # only build mode has goals; ordinary turns pay no file read per tool call
    notes = []
    arrived = goal_lines.notice(service, session)
    if arrived:
        notes.append(arrived)
    record = service.weave_goals.get(session.session_id)
    if record and record.get("wrapUp") and not record.get("wrapTold") and record.get("phase") == "working":
        with service.project_runner.guard:
            record = service.weave_goals.get(session.session_id)
            if record and not record.get("wrapTold"):
                record["wrapTold"] = True
                service.weave_goals.put(session.session_id, record)
                notes.append(WRAP_UP.format(share=record["tokens"] / max(1, record["tokenBudget"])))
    if not notes:
        return result
    return type(result)(result.ok, result.content + "\n\nRuntime note: " + "\n\n".join(notes), result.data)


def observe_failure(service, event):
    """Runtime listener: a Weave turn the provider failed before any goal existed is tried again later.

    The goal's own retries only begin once weave_goal has run; a first turn that met a provider out of
    capacity used to end there, and the person who sent it and went to bed found nothing in the morning.
    Only the facts are written here; the scheduler decides, with the session at rest.
    """
    if event.kind in {AgentEventKind.TURN_COMPLETED, AgentEventKind.TURN_CANCELLED}:
        if service.weave_retries.get(event.session_id):
            service.weave_retries.take(event.session_id)  # it went through, or the person stopped it
        return
    if event.kind is not AgentEventKind.TURN_FAILED or not _transient(event.data):
        return
    thread_id, now = event.session_id, time.time()
    library = getattr(service, "thread_library", None)
    if library:
        meta = library.read(thread_id)
        incoming = meta.get("incomingHandoff") or {}
        if incoming.get("turnId") == event.turn_id or any(item.get("sourceTurnId") == event.turn_id for item in meta.get("handoffs", [])):
            return  # handoff receipts own retries; never restart a parked source behind its receiver
    if thread_id in service._project_session_ids or drives(service, thread_id, event.turn_id):
        return  # a project's own agents and a goal's turns have their own retries
    earlier = service.weave_retries.get(thread_id) or {}
    if earlier.get("retrying") != event.turn_id:
        earlier = {}  # the person's own new message starts its own wait
    since = earlier.get("since") or now
    if now - since > RETRY_WINDOW:
        service.weave_retries.take(thread_id)
        return
    attempts = int(earlier.get("attempts", 0)) + 1
    service.weave_retries.put(thread_id, {"turn": event.turn_id, "attempts": attempts, "since": since,
                                          "retryAt": now + _delay(attempts)})


def _retry_start(service, thread_id, record):
    """Run a failed Weave turn again once its wait is over; anything the person did since cancels it."""
    if service._is_active(thread_id):
        return False
    session = service.store.load(thread_id)
    if (not getattr(session, "weave", False) or session.status is not AgentStatus.FAILED
            or session.current_turn_id != record.get("turn") or drives(service, thread_id, session.current_turn_id)):
        service.weave_retries.take(thread_id)
        return False
    if time.time() < record.get("retryAt", 0):
        return False
    turn_id, last = str(uuid.uuid4()), session.messages[-1] if session.messages else None
    # Until the attempt reports back, never twice at once; its failure continues this wait.
    record.update(retryAt=time.time() + RETRY_MAX, retrying=turn_id)
    service.weave_retries.put(thread_id, record)
    unanswered = last is not None and last.role is MessageRole.USER and not last.name

    def run():
        service._prepare_turn(session)
        if unanswered:  # the same input again: the runtime treats it as a retry, not a second message
            return service.runtime.start_turn(thread_id, last.content, turn_id=turn_id)
        return service.runtime._start_turn_once(thread_id, RETRY_NOTE, source="goal", turn_id=turn_id)

    service._launch(thread_id, run)
    return True


def advance(service):
    """One scheduler tick: bring each long goal one move forward; returns whether anything moved."""
    polled = service.__dict__.setdefault("_goal_polled", {})
    moved = False
    retries = getattr(service, "weave_retries", None)
    for thread_id, record in (retries.all().items() if retries else ()):
        try:
            moved = _retry_start(service, thread_id, record) or moved
        except (OSError, ValueError, RuntimeError) as exc:
            service.__dict__.setdefault("_goal_errors", {})[thread_id] = f"{type(exc).__name__}: {exc}"
    try:
        records = service.weave_goals.all()
    except (OSError, ValueError) as exc:
        # Preserve a damaged store for recovery without stopping unrelated project/program scheduling.
        service.__dict__.setdefault("_goal_errors", {})["store"] = f"{type(exc).__name__}: {exc}"
        return moved
    service.__dict__.get("_goal_errors", {}).pop("store", None)
    for thread_id, record in records.items():
        try:
            moved = _advance(service, thread_id, record, polled) or moved
        except (OSError, ValueError, RuntimeError) as exc:
            # A goal must never take the scheduler down; a session being written is read again next tick.
            service.__dict__.setdefault("_goal_errors", {})[thread_id] = f"{type(exc).__name__}: {exc}"
    return moved


def control(service, params):
    """The hub's stop, explicit budget changes, resume and dismiss."""
    thread_id = service._required_text(params, "threadId")
    action, record = params.get("action"), service.weave_goals.get(thread_id)
    if action == "resume_with_budget":
        if "tokenBudget" not in params:
            raise ValueError("Explicit tokenBudget is required to resume with a budget")
        action = "resume"
    if record is None or service.runtime.get_goal(thread_id) is None:
        raise ValueError("This conversation has no long goal")
    if "tokenBudget" in params and action not in {"resume", "set_budget"}:
        raise ValueError("Budget changes require set_budget or resume")
    if action in {"resume", "set_budget"}:
        if record["phase"] == "done":
            raise ValueError("This goal is finished")
        if "expectedStartedAt" in params and params["expectedStartedAt"] != record["startedAt"]:
            raise ValueError("The goal changed; refresh before changing its budget")
        _charge(service, thread_id, record)
        if "tokenBudget" in params:
            budget = params["tokenBudget"]
            if type(budget) is not int or not 1 <= budget <= 1_000_000_000 or budget <= record["tokens"]:
                raise ValueError("Total token budget must be an integer above usage and at most 1000000000")
            expected = params.get("expectedTokenBudget", record["tokenBudget"])
            if expected != record["tokenBudget"] and budget != record["tokenBudget"]:
                raise ValueError("The budget changed; refresh before changing it again")
            record["tokenBudget"] = budget
        elif action == "set_budget":
            raise ValueError("tokenBudget is required")
        if action == "resume" and record["tokens"] >= record["tokenBudget"]:
            raise ValueError("Goal budget exhausted; explicitly set a new total token budget before resuming")
    if action == "pause":
        _stop(service, thread_id, record, GoalStatus.PAUSED, "Stopped by the person")
        if service._is_active(thread_id):
            service.runtime.cancel(thread_id)
    elif action == "resume":
        record.update(reason="", stalls=0, failures=0, failingSince=0, retryAt=0, handledTurn=service.store.load(thread_id).current_turn_id)
        # Resuming a goal the checker stopped is the person's decision to go on: the next rejection starts a new count.
        # Kept, the count stopped the goal again on the first rejection after the person's resume.
        record.update(rejectionStalls=0, checksAtResume=record["checks"])
        service.weave_goals.put(thread_id, record)
        service.runtime.set_goal_status(thread_id, GoalStatus.ACTIVE)
    elif action == "set_budget":
        service.weave_goals.put(thread_id, record)
    elif action == "set_checker_model":
        # The checker decides what counts and when the goal stops; a stronger model there costs a few runs, not the
        # whole goal's work. Resolved now so a model without a key or outside policy is refused here, not at 3 a.m.
        selection, model = str(params.get("selection") or "").strip(), str(params.get("model") or "").strip()
        if selection:
            service.resolve_model({"selection": selection, "model": model})
            record["checkerModel"] = {"selection": selection, "model": model}
        else:
            record.pop("checkerModel", None)  # back to the conversation's model
        record.pop("checkerModelError", None)
        service.weave_goals.put(thread_id, record)
    elif action == "dismiss":
        goal_lines.stop_all(service, thread_id, record, "the person dismissed the goal")
        service.runtime.clear_goal(thread_id)
        service.weave_goals.take(thread_id)
    else:
        raise ValueError("action must be pause, resume, resume_with_budget, set_budget, set_checker_model or dismiss")
    return {"goal": view(service, thread_id)}


def view(service, thread_id):
    record = service.weave_goals.get(thread_id)
    goal = service.runtime.get_goal(thread_id) if record else None
    if goal is None:
        return None
    claimed = goal.status is GoalStatus.COMPLETE and record["phase"] != "done"  # until the check says so, it is not done
    phase = "checking" if claimed else record["phase"]
    if phase == "working" and service.store.load(thread_id).status is AgentStatus.WAITING_APPROVAL:
        phase = "approval"  # nothing moves until the person answers, however long the night
    return {"objective": goal.objective[:300], "status": "active" if claimed else goal.status.value,
            "startedAt": record["startedAt"],
            "phase": phase,
            "tokens": record["tokens"], "tokenBudget": record["tokenBudget"], "turns": record["turns"],
            "reason": record["reason"], "summary": record["summary"], "checked": record["checked"], "checks": record["checks"],
            "checkerModel": record.get("checkerModel"), "checkerModelError": record.get("checkerModelError", ""),
            "retryAt": record.get("checkerRetryAt", 0) if phase == "checking" else record["retryAt"] if record.get("failures") and phase == "working" else 0,
            "retryKind": (record.get("checkerRetryKind") if phase == "checking" else record.get("retryKind")) or "provider",
            "hours": record.get("hours") or 0, "deepens": record.get("deepens", 0),
            "agents": _working_agents(service, thread_id, record), "lines": goal_lines.view(record),
            **goal_charter.view(record), **goal_charter.records(record), **goal_depth.view(record)}
