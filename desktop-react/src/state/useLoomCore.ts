import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AddModelInput,
  ApprovalDecision,
  ContextCompactionProgress,
  ContextReport,
  InitializeResult,
  ModelRestartResult,
  ModelSnapshot,
  PendingApproval,
  ProjectListResult,
  ProjectRecord,
  ReasoningUpdateResult,
  ThreadReadResult,
  ThreadRecord,
  TranscriptItem,
  TurnRecord,
} from "../types/loom";
import { PRESENTATION_FRAME_MS } from "../presentationTiming";
import { isLoomWebRuntime } from "../webBridge";
import { preservePendingUserIdentity, reconcilePendingUserMessage } from "../pendingUserMessage";
import { buildApprovalResponse } from "./approvalProtocol";
import { switchCurrentModelForThread, switchModelProfileForThread } from "./modelSwitchRouting";
import { afterNextPaint } from "./afterNextPaint";
import { RetainedBudgetMap } from "./retainedBudgetMap";
import { runStartup, type StartupStage } from "./startupSequence";
import { conversationFromHash } from "./threadHandoff";
import { withThreadReadTimeout } from "./threadReadTimeout";
import { withProjectReadTimeout } from "./projectRead";
import { reconcileThreadCompletion, settleCompletedTurnItems, terminalStatus, type TerminalTurn } from "./turnCompletion";

type ThreadView = "active" | "archived";
type ThreadCounts = { active: number; archived: number; all: number };
type ThreadListResult = { threads: ThreadRecord[]; counts?: Partial<ThreadCounts> };
type ThreadReadCacheEntry = { result: ThreadReadResult; cachedAt: number };

// Reads of idle conversations kept for opening them again. Bounded by what they hold rather than by how many there
// are: three or four long conversations used to fill the old 16 MB, so flipping between a handful of them read from
// the Host every time.
const THREAD_READ_CACHE_LIMIT = 12;
const THREAD_READ_CACHE_BYTES = 64 * 1024 * 1024;
const THREAD_READ_CACHE_TTL_MS = 5 * 60_000;
const THREAD_READ_WINDOW_TURNS = 20;
const MODEL_CATALOG_POLL_MS = 10_000;
const ACTIVE_TURN_RECONCILE_MS = 15_000;

function flattenItems(turns: TurnRecord[]): TranscriptItem[] {
  return turns.flatMap((turn) => turn.items ?? []);
}

/**
 * New Hosts return a bounded turn window directly. Older Hosts ignore the
 * pagination parameters and return the whole thread; trim that response on the
 * client so long transcripts still avoid building thousands of React nodes.
 */
function normalizeThreadReadWindow(result: ThreadReadResult, beforeTurnId = ""): ThreadReadResult {
  const turns = result.turns ?? [];
  if (typeof result.hasMoreTurns === "boolean") {
    return {
      ...result,
      oldestTurnId: result.oldestTurnId ?? turns[0]?.id ?? null,
    };
  }

  let end = turns.length;
  if (beforeTurnId) {
    const cursorIndex = turns.findIndex((turn) => turn.id === beforeTurnId);
    if (cursorIndex < 0) {
      return { ...result, turns: [], hasMoreTurns: false, oldestTurnId: null };
    }
    end = cursorIndex;
  }
  const start = Math.max(0, end - THREAD_READ_WINDOW_TURNS);
  const windowTurns = turns.slice(start, end);
  return {
    ...result,
    turns: windowTurns,
    hasMoreTurns: start > 0,
    oldestTurnId: windowTurns[0]?.id ?? null,
  };
}

function buildItemIndex(items: TranscriptItem[]): Map<string, number> {
  const index = new Map<string, number>();
  for (let position = 0; position < items.length; position += 1) {
    index.set(items[position].id, position);
  }
  return index;
}

function indexedItemPosition(index: Map<string, number>, items: TranscriptItem[], itemId: string): number {
  const cached = index.get(itemId);
  if (cached !== undefined && items[cached]?.id === itemId) return cached;
  const repaired = items.findIndex((item) => item.id === itemId);
  if (repaired >= 0) index.set(itemId, repaired);
  else index.delete(itemId);
  return repaired;
}

function mergeDelta(item: TranscriptItem, delta: Record<string, unknown>): TranscriptItem {
  const next: TranscriptItem = { ...item };
  for (const [key, value] of Object.entries(delta)) {
    if (["text", "reasoning", "stdout", "stderr"].includes(key) && typeof value === "string") {
      next[key] = `${String(next[key] ?? "")}${value}`;
    } else if (key === "arguments" && delta.kind === "tool_call_argument" && typeof value === "string") {
      next.arguments = `${typeof next.arguments === "string" ? next.arguments : ""}${value}`;
    } else {
      next[key] = value;
    }
  }
  return next;
}

function mergeQueuedDelta(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...(previous ?? {}) };
  for (const [key, value] of Object.entries(incoming)) {
    if (["text", "reasoning", "stdout", "stderr"].includes(key) && typeof value === "string") {
      next[key] = `${String(next[key] ?? "")}${value}`;
    } else if (key === "arguments" && incoming.kind === "tool_call_argument" && typeof value === "string") {
      next.kind = incoming.kind;
      next.arguments = `${typeof next.arguments === "string" ? next.arguments : ""}${value}`;
    } else {
      next[key] = value;
    }
  }
  return next;
}

function getBridge(): Window["loom"] | null {
  return Reflect.get(window, "loom") as Window["loom"] | null;
}

function requireBridge(): Window["loom"] {
  const bridge = getBridge();
  if (!bridge) {
    throw new Error("Loom preload bridge is unavailable. Check the Electron preload build.");
  }
  return bridge;
}

function threadIsRunning(thread?: ThreadRecord | null): boolean {
  return thread?.status === "running" || thread?.status === "waiting_approval";
}

function itemIsTerminalTurnError(item: TranscriptItem): boolean {
  if (item.type !== "error") return false;
  const status = String(item.status ?? "").toLowerCase();
  return !["started", "running", "streaming", "pending", "waiting"].includes(status);
}

function terminalErrorTurnId(items: TranscriptItem[], preferredTurnId?: string | null): string {
  const preferred = String(preferredTurnId ?? "").trim();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!itemIsTerminalTurnError(item)) continue;
    const turnId = String(item.turnId ?? "").trim();
    if (!preferred || !turnId || turnId === preferred) return turnId || preferred;
  }
  return "";
}

function modelsForThread(snapshot: ModelSnapshot | null, thread?: ThreadRecord | null): ModelSnapshot | null {
  if (!snapshot || !thread?.modelSelection) return snapshot;
  const profile = snapshot.profiles.find((candidate) => candidate.selection === thread.modelSelection);

  if (!profile) {
    const personal = thread.modelSelection.startsWith("profile:") || thread.modelSelection.startsWith("saved:");
    const unknown = !personal && snapshot.policySync?.state !== "fresh";
    // Catalog refreshes are allowed to remove models, but a conversation is an
    // immutable record of the model it was bound to. Preserve that binding in
    // the UI with its catalog status instead of falling back visually (or
    // operationally) to whatever model happens to be globally current.
    const model = String(thread.model || "").trim() || "Unavailable model";
    const adapter = String(thread.modelProvider || "").trim() || "openai-compatible";
    const unavailable = {
      selection: thread.modelSelection,
      id: `unavailable:${thread.modelSelection}`,
      kind: personal ? "saved" as const : "builtin" as const,
      name: model,
      adapter,
      baseUrl: String(thread.modelBaseUrl || ""),
      model,
      available: unknown,
      catalogState: unknown ? "unknown" as const : "retired" as const,
      catalogSource: "runtime",
      statusMessage: unknown ? "Model catalog is syncing; this conversation keeps its connection."
        : "This model is no longer advertised by the provider. Choose another model to replace this conversation binding.",
      vision: thread.modelVision ?? null,
      reasoning: null,
    };
    return {
      ...snapshot,
      profiles: [...snapshot.profiles, unavailable],
      current: {
        ...unavailable,
        provider: adapter,
        reasoning: thread.reasoning
          ? { kind: thread.reasoning.kind, value: thread.reasoning.value, defaultValue: thread.reasoning.value, options: [], source: "thread" }
          : null,
      },
    };
  }

  const reasoning = profile.reasoning && thread.reasoning
    ? { ...profile.reasoning, ...thread.reasoning }
    : profile.reasoning ?? null;
  return {
    ...snapshot,
    current: {
      ...profile,
      model: thread.model || profile.model,
      // Historic transport strings are not connection authority. The stable
      // selection resolves the current personal endpoint or account gateway.
      provider: profile.adapter,
      baseUrl: profile.baseUrl,
      // `profile` is the catalogue entry resolved just now; `modelVision` is a
      // snapshot taken whenever this thread last switched models. For a
      // capability the live answer wins -- reading the snapshot first left
      // threads permanently refusing images after the catalogue was corrected,
      // with no way back: the block applies before a turn can start, and a turn
      // is what would have refreshed the record. A saved model's user-declared
      // `vision: false` reaches us through `profile`, so it still holds.
      vision: profile.vision ?? null,
      reasoning,
    },
  };
}

function turnStartFromRead(result: ThreadReadResult): number | null {
  if (!threadIsRunning(result.thread)) return null;
  const currentTurn = result.thread.currentTurnId
    ? (result.turns ?? []).find((turn) => turn.id === result.thread.currentTurnId)
    : [...(result.turns ?? [])].reverse().find((turn) => turn.status === "running" || turn.status === "waiting_approval");
  const stamp = Date.parse(String(currentTurn?.startedAt ?? ""));
  return Number.isFinite(stamp) ? stamp : Date.now();
}

export function useLoom() {
  const [connection, setConnection] = useState<"connecting" | "ready" | "error">("connecting");
  const [startupStage, setStartupStage] = useState<StartupStage>("runtime");
  const [error, setError] = useState("");
  const [runtime, setRuntime] = useState<InitializeResult["runtime"]>({});
  const [models, setModels] = useState<ModelSnapshot | null>(null);
  const modelSwitchTasks = useRef(new Map<string, Promise<void>>());
  const modelSwitchVersions = useRef(new Map<string, number>());
  const [pendingModels, setPendingModels] = useState<Record<string, ModelSnapshot["profiles"][number]>>({});
  const modelRefreshRevision = useRef(0);
  const [modelBusy, setModelBusy] = useState(false);
  const [threads, setThreads] = useState<ThreadRecord[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [projectsSupported, setProjectsSupported] = useState(false);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState("");
  const projectReadRevision = useRef(0);
  const [threadView, setThreadViewState] = useState<ThreadView>("active");
  const [threadCounts, setThreadCounts] = useState<ThreadCounts>({ active: 0, archived: 0, all: 0 });
  const [active, setActive] = useState<ThreadReadResult | null>(null);
  const [openingThreadId, setOpeningThreadId] = useState("");
  const [loadingOlderTurns, setLoadingOlderTurns] = useState(false);
  const [items, setItems] = useState<TranscriptItem[]>([]);
  const [turnActive, setTurnActive] = useState(false);
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null);
  const [modelActivity, setModelActivity] = useState<{ turnId: string; active: boolean; contentGapSeconds: number; phase?: string } | null>(null);
  const [context, setContext] = useState<ContextReport | null>(null);
  const [compactionProgress, setCompactionProgress] = useState<ContextCompactionProgress | null>(null);
  const compacting = compactionProgress?.status === "started" || compactionProgress?.status === "running";
  const draftThreadParamsRef = useRef<Record<string, unknown>>({});
  const [draftPermissionMode, setDraftPermissionMode] = useState<string | undefined>(undefined);
  const homeSendPendingRef = useRef(false);
  const activeIdRef = useRef("");
  const activeTurnIdRef = useRef("");
  const openRequestRef = useRef(0);
  const openingThreadIdRef = useRef("");
  const loadingOlderTurnsRef = useRef(false);
  const threadReadCacheRef = useRef<Map<string, ThreadReadCacheEntry>>(new RetainedBudgetMap(THREAD_READ_CACHE_LIMIT, THREAD_READ_CACHE_BYTES));
  const threadReadInflightRef = useRef<Map<string, Promise<ThreadReadResult>>>(new Map());
  const threadsRef = useRef<ThreadRecord[]>([]);
  const threadViewRef = useRef<ThreadView>("active");
  const terminalErrorTurnRef = useRef("");
  const terminalTurnRef = useRef<TerminalTurn | null>(null);
  const threadStateRevisionRef = useRef(0);
  const itemIndexRef = useRef<Map<string, number>>(new Map());
  const pendingItemDeltasRef = useRef<Map<string, Record<string, unknown>>>(new Map());
  const deltaFlushTimerRef = useRef<number | null>(null);

  const flushPendingItemDeltas = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) {
      window.clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    if (!pendingItemDeltasRef.current.size) return;

    const pending = pendingItemDeltasRef.current;
    pendingItemDeltasRef.current = new Map();
    // Streaming paint may yield to urgent input; retain every received delta.
    startTransition(() => setItems((current) => {
      let next: TranscriptItem[] | null = null;
      for (const [itemId, delta] of pending) {
        const index = indexedItemPosition(itemIndexRef.current, next ?? current, itemId);
        if (index < 0) continue;
        next ??= [...current];
        next[index] = mergeDelta(next[index], delta);
      }
      return next ?? current;
    }));
  }, []);

  const scheduleItemDeltaFlush = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) return;
    deltaFlushTimerRef.current = window.setTimeout(() => {
      deltaFlushTimerRef.current = null;
      flushPendingItemDeltas();
    }, PRESENTATION_FRAME_MS);
  }, [flushPendingItemDeltas]);

  useEffect(() => () => {
    if (deltaFlushTimerRef.current !== null) window.clearTimeout(deltaFlushTimerRef.current);
    deltaFlushTimerRef.current = null;
    pendingItemDeltasRef.current.clear();
  }, []);

  useEffect(() => {
    activeIdRef.current = active?.thread.id ?? "";
    activeTurnIdRef.current = String(active?.thread.currentTurnId ?? "");
  }, [active?.thread.currentTurnId, active?.thread.id]);

  useEffect(() => {
    threadsRef.current = threads;
  }, [threads]);

  const installItems = useCallback((next: TranscriptItem[]) => {
    if (deltaFlushTimerRef.current !== null) window.clearTimeout(deltaFlushTimerRef.current);
    deltaFlushTimerRef.current = null;
    pendingItemDeltasRef.current.clear();
    itemIndexRef.current = buildItemIndex(next);
    setItems(next);
  }, []);

  const clearActive = useCallback(() => {
    threadStateRevisionRef.current += 1;
    openRequestRef.current += 1;
    draftThreadParamsRef.current = {};
    setDraftPermissionMode(undefined);
    activeIdRef.current = "";
    activeTurnIdRef.current = "";
    terminalErrorTurnRef.current = "";
    terminalTurnRef.current = null;
    openingThreadIdRef.current = "";
    loadingOlderTurnsRef.current = false;
    setOpeningThreadId("");
    setLoadingOlderTurns(false);
    setActive(null);
    installItems([]);
    setTurnActive(false);
    setTurnStartedAt(null);
    setContext(null);
    setCompactionProgress(null);
  }, [installItems]);

  const refreshContext = useCallback(async (threadId: string) => {
    if (!threadId) return null;
    try {
      const result = await requireBridge().call<{ context: ContextReport }>("thread/context", { threadId });
      // A slow report for a thread the user already left must not overwrite the
      // one they are looking at now.
      if (activeIdRef.current !== threadId) return null;
      setContext(result.context ?? null);
      return result.context ?? null;
    } catch {
      // An older app server without the context capability simply has no meter.
      return null;
    }
  }, []);

  const compactContext = useCallback(async (keepRecent?: number) => {
    const threadId = activeIdRef.current;
    if (!threadId) return;
    const optimistic: ContextCompactionProgress = {
      threadId,
      operationId: "pending",
      status: "started",
      stage: "queued",
      message: "Context compaction queued",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    setCompactionProgress(optimistic);
    try {
      const result = await requireBridge().call<{
        operationId: string;
        startedAt: string;
      }>("thread/compact", {
        threadId,
        ...(keepRecent ? { keepRecent } : {}),
      });
      setCompactionProgress((current) => current && current.threadId === threadId
        ? { ...current, operationId: result.operationId, startedAt: result.startedAt || current.startedAt }
        : current);
    } catch (error) {
      setCompactionProgress(null);
      throw error;
    }
  }, []);

  const refreshThreads = useCallback(async (viewOverride?: ThreadView) => {
    const view = viewOverride ?? threadViewRef.current;
    const result = await requireBridge().call<ThreadListResult>("thread/list", { view, limit: 100 });
    const next = result.threads ?? [];
    setThreads(next);
    if (result.counts) {
      setThreadCounts((current) => ({
        active: Number(result.counts?.active ?? current.active),
        archived: Number(result.counts?.archived ?? current.archived),
        all: Number(result.counts?.all ?? current.all),
      }));
    }
    return next;
  }, []);

  const refreshProjects = useCallback(async () => {
    const revision = ++projectReadRevision.current;
    setProjectsLoading(true);
    try {
      const result = await withProjectReadTimeout(requireBridge().call<ProjectListResult>("project/list", {}));
      if (!Array.isArray(result.projects)) throw new Error("电脑返回的项目列表不完整，请刷新重试");
      if (revision === projectReadRevision.current) {
        setProjects(result.projects);
        setProjectsSupported(true);
        setProjectsError("");
      }
      return result.projects ?? [];
    } catch (cause) {
      if (revision === projectReadRevision.current) setProjectsError(cause instanceof Error ? cause.message : String(cause));
      return [];
    } finally { if (revision === projectReadRevision.current) setProjectsLoading(false); }
  }, []);

  const createProject = useCallback(async (root: string, name?: string) => {
    const params: Record<string, unknown> = { root };
    if (name?.trim()) params.name = name.trim();
    const result = await requireBridge().call<{ project: ProjectRecord }>("project/create", params);
    await refreshProjects();
    return result.project;
  }, [refreshProjects]);

  const renameProject = useCallback(async (projectId: string, name: string) => {
    await requireBridge().call("project/rename", { projectId, name });
    await refreshProjects();
  }, [refreshProjects]);

  const setProjectInstructions = useCallback(async (projectId: string, instructions: string) => {
    const result = await requireBridge().call<{ project: ProjectRecord }>("project/set_instructions", {
      projectId,
      instructions,
    });
    const updated = result.project;
    setProjects((current) => current.map((project) => (project.id === updated.id ? updated : project)));
    return updated;
  }, []);

  const removeProject = useCallback(async (projectId: string) => {
    await requireBridge().call("project/remove", { projectId });
    await refreshProjects();
    await refreshThreads();
  }, [refreshProjects, refreshThreads]);

  const refreshModels = useCallback(async (forceRefresh = false) => {
    const revision = ++modelRefreshRevision.current;
    const snapshot = await requireBridge().listModels<ModelSnapshot>(forceRefresh);
    if (modelRefreshRevision.current === revision) setModels(snapshot);
    return snapshot;
  }, []);

  const rememberThreadRead = useCallback((result: ThreadReadResult) => {
    const threadId = result.thread.id;
    const cache = threadReadCacheRef.current;
    cache.delete(threadId);
    if (threadIsRunning(result.thread)) return;
    cache.set(threadId, { result, cachedAt: Date.now() });
    while (cache.size > THREAD_READ_CACHE_LIMIT) {
      const oldest = cache.keys().next().value as string | undefined;
      if (!oldest) break;
      cache.delete(oldest);
    }
  }, []);

  const cachedThreadRead = useCallback((threadId: string): ThreadReadResult | null => {
    const entry = threadReadCacheRef.current.get(threadId);
    if (!entry) return null;
    if (Date.now() - entry.cachedAt > THREAD_READ_CACHE_TTL_MS) {
      threadReadCacheRef.current.delete(threadId);
      return null;
    }
    const listed = threadsRef.current.find((thread) => thread.id === threadId);
    if (
      listed
      && listed.updatedAt
      && entry.result.thread.updatedAt
      && listed.updatedAt !== entry.result.thread.updatedAt
    ) {
      threadReadCacheRef.current.delete(threadId);
      return null;
    }
    threadReadCacheRef.current.set(threadId, entry);
    return entry.result;
  }, []);

  const readThread = useCallback((threadId: string, beforeTurnId = ""): Promise<ThreadReadResult> => {
    const requestKey = `${threadId}:${beforeTurnId || "latest"}`;
    const existing = threadReadInflightRef.current.get(requestKey);
    if (existing) return existing;

    const request = withThreadReadTimeout(requireBridge()
      .call<ThreadReadResult>("thread/read", {
        threadId,
        presentationOnly: true,
        turnLimit: THREAD_READ_WINDOW_TURNS,
        ...(beforeTurnId ? { beforeTurnId } : {}),
      }))
      .then((result) => {
        if (result.thread?.id !== threadId) {
          throw new Error("电脑返回了其他对话，未切换。请刷新后重试。");
        }
        return normalizeThreadReadWindow(result, beforeTurnId);
      })
      .finally(() => {
        if (threadReadInflightRef.current.get(requestKey) === request) {
          threadReadInflightRef.current.delete(requestKey);
        }
      });
    threadReadInflightRef.current.set(requestKey, request);
    return request;
  }, []);

  // `pressed`: a finger is on this row now. Even a running conversation is then read ahead: nothing of it is kept, but
  // the open that follows joins the read already on its way.
  const prefetchThread = useCallback((threadId: string, pressed = false) => {
    const normalized = threadId.trim();
    if (!normalized || normalized === activeIdRef.current) return;
    const listed = threadsRef.current.find((thread) => thread.id === normalized);
    if (!listed || (threadIsRunning(listed) && !pressed)) return;
    if (cachedThreadRead(normalized)) return;

    void readThread(normalized)
      .then((result) => rememberThreadRead(result))
      .catch(() => {
        // Hover/focus prefetch is opportunistic. Navigation itself will surface
        // a real read failure if the user actually opens this conversation.
      });
  }, [cachedThreadRead, readThread, rememberThreadRead]);

  const applyThreadRead = useCallback((result: ThreadReadResult) => {
    threadStateRevisionRef.current += 1;
    activeIdRef.current = result.thread.id;
    loadingOlderTurnsRef.current = false;
    setLoadingOlderTurns(false);
    activeTurnIdRef.current = String(result.thread.currentTurnId ?? "");
    const nextItems = flattenItems(result.turns ?? []);
    const terminalTurnId = terminalErrorTurnId(nextItems, result.thread.currentTurnId);
    terminalErrorTurnRef.current = terminalTurnId;
    const completion = reconcileThreadCompletion(result.thread, result.turns, terminalTurnRef.current);
    terminalTurnRef.current = completion.terminal;
    const normalizedResult = terminalTurnId && threadIsRunning(result.thread)
      ? {
          ...result,
          thread: {
            ...result.thread,
            status: "failed",
          },
        }
      : { ...result, thread: completion.thread };

    setActive(normalizedResult);
    installItems((result.turns ?? []).reduce(settleCompletedTurnItems, nextItems));
    const running = threadIsRunning(normalizedResult.thread);
    setTurnActive(running);
    setTurnStartedAt(running ? turnStartFromRead(normalizedResult) : null);
    setContext(null);
    setCompactionProgress(null);
    rememberThreadRead(normalizedResult);
    void refreshContext(normalizedResult.thread.id);
  }, [installItems, refreshContext, rememberThreadRead]);

  // Refresh the active thread before showing model controls. The UI may have
  // missed a terminal event during relay reconnect; a short authoritative read
  // clears stale `running`/approval badges without replacing conversation items.
  const refreshActiveThreadState = useCallback(async () => {
    const threadId = activeIdRef.current;
    if (!threadId) return;
    const turnId = activeTurnIdRef.current;
    const revision = threadStateRevisionRef.current;
    const result = await withThreadReadTimeout(requireBridge().call<ThreadReadResult>("thread/read", {
      threadId,
      presentationOnly: true,
      turnLimit: 1,
    }));
    if (activeIdRef.current !== threadId
      || activeTurnIdRef.current !== turnId
      || threadStateRevisionRef.current !== revision) return;
    if (!result.thread || result.thread.id !== threadId) return;
    // A cached/late Host snapshot of a different turn cannot end the turn the
    // user just started. New generations enter through start/update/read flows.
    if (turnId && String(result.thread.currentTurnId ?? "") !== turnId) return;
    const completion = reconcileThreadCompletion(result.thread, result.turns, terminalTurnRef.current);
    const next = completion.thread;
    terminalTurnRef.current = completion.terminal;
    activeTurnIdRef.current = String(next.currentTurnId ?? "");
    threadStateRevisionRef.current += 1;
    setActive((current) => current?.thread.id === threadId ? { ...current, thread: next,
      pendingApproval: completion.terminal ? null : current.pendingApproval,
      turns: (current.turns ?? []).map(turn => turn.id === completion.terminal?.turnId
        ? { ...turn, status: completion.terminal.status } : turn) } : current);
    if (completion.terminal) {
      flushPendingItemDeltas();
      const terminal = result.turns?.find(turn => turn.id === completion.terminal?.turnId);
      if (terminal) setItems(current => settleCompletedTurnItems(current, terminal));
    }
    setThreads((current) => current.map((thread) => thread.id === threadId ? next : thread));
    const running = threadIsRunning(next);
    setTurnActive(running);
    if (!running) setTurnStartedAt(null);
  }, [flushPendingItemDeltas]);

  useEffect(() => {
    if (connection !== "ready" || !turnActive) return;
    let disposed = false;
    let inflight = false;
    const reconcile = () => {
      if (disposed || inflight || document.visibilityState !== "visible") return;
      inflight = true;
      void refreshActiveThreadState().catch(() => {
        // Transport failure is not task completion. A later poll/focus retries.
      }).finally(() => { inflight = false; });
    };
    const timer = window.setInterval(reconcile, ACTIVE_TURN_RECONCILE_MS);
    window.addEventListener("focus", reconcile);
    document.addEventListener("visibilitychange", reconcile);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", reconcile);
      document.removeEventListener("visibilitychange", reconcile);
    };
  }, [connection, turnActive, refreshActiveThreadState]);

  const openThread = useCallback(async (threadId: string) => {
    const normalized = threadId.trim();
    if (!normalized) return;
    if (openingThreadIdRef.current === normalized) return;

    if (normalized === activeIdRef.current) {
      if (openingThreadIdRef.current && openingThreadIdRef.current !== normalized) {
        openRequestRef.current += 1;
        openingThreadIdRef.current = "";
        setOpeningThreadId("");
      }
      return;
    }

    const requestId = ++openRequestRef.current;
    openingThreadIdRef.current = normalized;
    setOpeningThreadId(normalized);

    const cached = cachedThreadRead(normalized);
    if (cached) {
      // The click is answered first: the selection, the title and the dimmed surface are on screen before the
      // conversation is built, which is a few frames' work in one task. Applied in the click itself, that work stood
      // in front of the first thing the reader could see change.
      await afterNextPaint();
      if (openRequestRef.current !== requestId) return;
      applyThreadRead(cached);
      openingThreadIdRef.current = "";
      setOpeningThreadId("");
      return;
    }

    try {
      const result = await readThread(normalized);
      if (openRequestRef.current !== requestId) return;
      // Navigation and releasing its blocking overlay are urgent. Putting them
      // in a transition lets ongoing stream updates indefinitely delay commit.
      applyThreadRead(result);
      openingThreadIdRef.current = "";
      setOpeningThreadId("");
    } catch (cause) {
      if (openRequestRef.current !== requestId) return;
      throw cause;
    } finally {
      if (openRequestRef.current === requestId && openingThreadIdRef.current === normalized) {
        openingThreadIdRef.current = "";
        setOpeningThreadId("");
      }
    }
  }, [applyThreadRead, cachedThreadRead, readThread]);

  const loadOlderTurns = useCallback(async () => {
    const snapshot = active;
    if (
      !snapshot?.thread.id
      || !snapshot.hasMoreTurns
      || loadingOlderTurnsRef.current
    ) return;

    const threadId = snapshot.thread.id;
    const oldestTurnId = snapshot.turns?.[0]?.id || snapshot.oldestTurnId || "";
    if (!oldestTurnId) return;

    loadingOlderTurnsRef.current = true;
    setLoadingOlderTurns(true);
    try {
      const page = await readThread(threadId, oldestTurnId);
      if (activeIdRef.current !== threadId) return;

      const olderTurns = page.turns ?? [];
      if (!olderTurns.length) {
        setActive((current) => current && current.thread.id === threadId
          ? { ...current, hasMoreTurns: false }
          : current);
        return;
      }

      setActive((current) => {
        if (!current || current.thread.id !== threadId) return current;
        const existingTurnIds = new Set((current.turns ?? []).map((turn) => turn.id));
        const prependedTurns = olderTurns.filter((turn) => !existingTurnIds.has(turn.id));
        return {
          ...current,
          turns: [...prependedTurns, ...(current.turns ?? [])],
          hasMoreTurns: Boolean(page.hasMoreTurns),
          oldestTurnId: prependedTurns[0]?.id ?? current.oldestTurnId ?? null,
        };
      });

      const olderItems = flattenItems(olderTurns);
      setItems((current) => {
        const existingItemIds = new Set(current.map((item) => item.id));
        const prependedItems = olderItems.filter((item) => !existingItemIds.has(item.id));
        if (!prependedItems.length) return current;
        const next = [...prependedItems, ...current];
        itemIndexRef.current = buildItemIndex(next);
        return next;
      });
    } finally {
      loadingOlderTurnsRef.current = false;
      setLoadingOlderTurns(false);
    }
  }, [active, readThread]);

  const ensureSelection = useCallback(async (list: ThreadRecord[], preferredId = activeIdRef.current) => {
    if (preferredId && list.some((thread) => thread.id === preferredId)) return;
    if (list.length) {
      await openThread(list[0].id);
    } else {
      clearActive();
    }
  }, [clearActive, openThread]);

  const setThreadView = useCallback(async (view: ThreadView) => {
    threadViewRef.current = view;
    setThreadViewState(view);
    const list = await refreshThreads(view);
    const currentId = activeIdRef.current;
    if (currentId && list.some((thread) => thread.id === currentId)) return list;

    // A list-view switch is navigation, not a request to open whichever row
    // happens to sort first. Invalidate any in-flight read from the previous
    // view, then leave the destination list unselected until the user clicks.
    openRequestRef.current += 1;
    clearActive();
    return list;
  }, [clearActive, refreshThreads]);

  const newThread = useCallback(async (workspace?: string, projectId?: string) => {
    clearActive();
    threadViewRef.current = "active";
    setThreadViewState("active");
    draftThreadParamsRef.current = projectId?.trim()
      ? { projectId: projectId.trim() }
      : workspace?.trim()
        ? { workspace: workspace.trim() }
        : {};
    void refreshThreads("active");
  }, [clearActive, refreshThreads]);

  const startThread = useCallback(async (pendingMessage?: TranscriptItem, draftParams = draftThreadParamsRef.current, navigationVersion = openRequestRef.current,
                                         beforeOpen?: (thread: ThreadRecord) => void) => {
    const requestId = openRequestRef.current === navigationVersion ? ++openRequestRef.current : -1;
    const result = await requireBridge().call<{ thread: ThreadRecord }>("thread/start", draftParams);
    setThreads((current) => {
      const exists = current.some((thread) => thread.id === result.thread.id);
      return exists
        ? current.map((thread) => thread.id === result.thread.id ? result.thread : thread)
        : [result.thread, ...current];
    });
    setThreadCounts((current) => ({
      active: current.active + 1,
      archived: current.archived,
      all: current.all + 1,
    }));

    // thread/start already returns the complete record for a brand-new, empty
    // conversation. Render it immediately instead of serially rescanning the
    // catalogue and reading the same empty thread back from disk.
    if (openRequestRef.current === requestId) {
      // The caller's own state for the new thread (its mode) lands in the same render as the thread.
      beforeOpen?.(result.thread);
      threadViewRef.current = "active";
      setThreadViewState("active");
      activeIdRef.current = result.thread.id;
      activeTurnIdRef.current = "";
      terminalErrorTurnRef.current = "";
      openingThreadIdRef.current = "";
      setOpeningThreadId("");
      setActive({ thread: result.thread, turns: [], hasMoreTurns: false, oldestTurnId: null });
      installItems(pendingMessage ? [{ ...pendingMessage, threadId: result.thread.id }] : []);
      setTurnActive(false);
      setTurnStartedAt(null);
      setContext(null);
      setCompactionProgress(null);
    }
    void refreshThreads("active");
    return result.thread;
  }, [installItems, refreshThreads]);

  // A mode choice can materialize the draft without sending a user turn or model request.
  // With params it creates the thread there directly (the 建造 hub's quill): the open conversation stays on screen
  // until the new one replaces it, instead of falling back to the home page while the Host works.
  const createEmptyThread = useCallback(async (options: { params?: { workspace?: string; projectId?: string };
                                                         beforeOpen?: (thread: ThreadRecord) => void } = {}) => {
    if (homeSendPendingRef.current) throw new Error("正在创建对话，请稍后重试。");
    homeSendPendingRef.current = true;
    const draftParams = options.params ? { ...options.params } : { ...draftThreadParamsRef.current };
    const navigationVersion = openRequestRef.current;
    try {
      while (modelSwitchTasks.current.has("draft")) await modelSwitchTasks.current.get("draft");
      return await startThread(undefined, draftParams, navigationVersion, options.beforeOpen);
    } finally {
      homeSendPendingRef.current = false;
    }
  }, [startThread]);

  const renameThread = useCallback(async (threadId: string, title: string) => {
    const result = await requireBridge().call<{ thread: ThreadRecord }>("thread/rename", { threadId, title });
    const updated = result.thread;
    setThreads((current) => current.map((thread) => (thread.id === updated.id ? updated : thread)));
    setActive((current) => current && current.thread.id === updated.id ? { ...current, thread: updated } : current);
  }, []);

  // `next` chooses what opens if the open conversation leaves the list; without it, the list's first row.
  const archiveThread = useCallback(async (threadId: string, archived: boolean, next?: (list: ThreadRecord[]) => ThreadRecord | undefined) => {
    await requireBridge().call<{ thread: ThreadRecord }>("thread/archive", { threadId, archived });
    const list = await refreshThreads();
    await ensureSelection(next ? (() => { const row = next(list); return row ? [row] : []; })() : list);
  }, [ensureSelection, refreshThreads]);

  const deleteThread = useCallback(async (threadId: string) => {
    await requireBridge().call("thread/delete", { threadId });
    if (activeIdRef.current === threadId || openingThreadIdRef.current === threadId) clearActive();
    return refreshThreads();
  }, [clearActive, refreshThreads]);

  const forkThread = useCallback(async (threadId: string) => {
    const result = await requireBridge().call<{ thread: ThreadRecord }>("thread/fork", { threadId });
    threadViewRef.current = "active";
    setThreadViewState("active");
    await refreshThreads("active");
    await openThread(result.thread.id);
  }, [openThread, refreshThreads]);

  const send = useCallback(async (input: string, attachments: { path: string; name: string }[] = [], toolSelection?: string[] | null,
                                  options: { weave?: boolean; weaveBudget?: number } = {}) => {
    if (!input.trim() && !attachments.length) return;
    if (active?.thread.archived) throw new Error("该对话已归档，请先取消归档再发送。");
    if (!active?.thread.id && homeSendPendingRef.current) throw new Error("正在创建对话，请等待当前消息发送完成。");
    const selectedThreadId = active?.thread.id || "";
    const draftParams = { ...draftThreadParamsRef.current };
    const navigationVersion = openRequestRef.current;
    const pendingId = `pending-user-${crypto.randomUUID()}`;
    const pendingMessage: TranscriptItem = {
      id: pendingId, clientMessageId: pendingId, threadId: selectedThreadId, type: "user_message",
      text: input.trim(), hasAttachments: attachments.length > 0,
      optimisticAttachments: attachments.length ? attachments.map((attachment) => ({ ...attachment })) : undefined,
      status: "sending", submittedAt: new Date().toISOString(),
    };
    // Acknowledge the click before model selection or thread creation can await
    // network/disk work. The new thread adopts this same message identity.
    setItems((current) => [...current, pendingMessage]);
    if (!selectedThreadId) homeSendPendingRef.current = true;
    let thread = active?.thread;
    try {
      // A second selection may arrive while the previous request is settling.
      while (modelSwitchTasks.current.has(selectedThreadId || "draft")) {
        await modelSwitchTasks.current.get(selectedThreadId || "draft");
      }
      if (!thread) {
        thread = await startThread(pendingMessage, draftParams, navigationVersion);
      }
      threadReadCacheRef.current.delete(thread.id);
      if (activeIdRef.current === thread.id) {
        threadStateRevisionRef.current += 1;
        setTurnActive(true);
        setTurnStartedAt(Date.now());
      }
      const threadId = thread.id;
      const params: Record<string, unknown> = { threadId: thread.id, input: input.trim() };
      if (attachments.length) params.attachments = attachments;
      if (toolSelection !== undefined) params.toolSelection = toolSelection;
      // Weave mode's turns: the agent also gets the project tools (the Host leaves them out otherwise).
      if (options.weave) params.weave = true;
      if (options.weaveBudget) params.weaveBudget = options.weaveBudget;
      const result = await requireBridge().call<{ turn: TurnRecord }>("turn/start", params);
      threadReadCacheRef.current.delete(threadId);
      const turn = result.turn;
      // The sidebar is fed by the thread list, not active.thread. Promote the
      // acknowledged run immediately even if the host notification is delayed.
      setThreads((current) => current.map((entry) => entry.id === threadId
        && !(entry.currentTurnId === turn.id && terminalStatus(entry.status))
        ? { ...entry, status: "running", paused: false, currentTurnId: turn.id }
        : entry));
      setItems((current) => current.map((item) => item.id === pendingId ? { ...item, turnId: turn.id } : item));
      setActive((current) => current && current.thread.id === threadId
        && !(current.thread.currentTurnId === turn.id && terminalStatus(current.thread.status))
        ? {
            ...current,
            pendingApproval: null,
            thread: {
              ...current.thread,
              status: "running",
              paused: false,
              currentTurnId: turn.id,
            },
          }
        : current);
    } catch (cause) {
      setItems((current) => current.filter((item) => item.id !== pendingId));
      if (activeIdRef.current === (thread?.id || selectedThreadId)) {
        setTurnActive(false);
        setTurnStartedAt(null);
      }
      if (cause instanceof Error && thread?.id) Object.assign(cause, { sendThreadId: thread.id });
      throw cause;
    } finally {
      if (!selectedThreadId) homeSendPendingRef.current = false;
    }
  }, [active?.thread, startThread]);

  const setPaused = useCallback(async (paused: boolean) => {
    const thread = active?.thread;
    if (!thread?.currentTurnId) return;
    const result = await requireBridge().call<{ paused: boolean; accepted: boolean }>(paused ? "turn/pause" : "turn/resume", { threadId: thread.id, turnId: thread.currentTurnId });
    if (!result.accepted) throw new Error("任务尚未开始或已经结束，请刷新任务状态后重试。");
    setActive(current => current?.thread.id === thread.id && current.thread.currentTurnId === thread.currentTurnId
      ? { ...current, thread: { ...current.thread, paused: result.paused } } : current);
    setThreads(current => current.map(entry => entry.id === thread.id && entry.currentTurnId === thread.currentTurnId
      ? { ...entry, paused: result.paused } : entry));
  }, [active?.thread]);

  const interrupt = useCallback(async () => {
    if (!active?.thread.id || !active.thread.currentTurnId) return;
    await requireBridge().call("turn/interrupt", {
      threadId: active.thread.id,
      turnId: active.thread.currentTurnId,
    });
  }, [active?.thread.currentTurnId, active?.thread.id]);

  const setPermissionMode = useCallback(async (permissionMode: string) => {
    if (!active?.thread.id) {
      draftThreadParamsRef.current = { ...draftThreadParamsRef.current, permissionMode };
      setDraftPermissionMode(permissionMode);
      return;
    }
    if (active.thread.archived) return;
    const result = await requireBridge().call<{ thread: ThreadRecord }>("thread/set_permission_mode", {
      threadId: active.thread.id,
      permissionMode,
    });
    const updated = result.thread;
    setThreads((current) => current.map((thread) => (thread.id === updated.id ? updated : thread)));
    setActive((current) => current && current.thread.id === updated.id ? { ...current, thread: updated } : current);
  }, [active?.thread.archived, active?.thread.id]);

  const applyModelRestart = useCallback(async (result: ModelRestartResult) => {
    ++modelRefreshRevision.current;
    setRuntime((current) => ({ ...current, ...(result.initialization.runtime ?? {}) }));
    setModels(result.models);
    if (result.thread) {
      const updated = result.thread;
      setThreads((current) => current.map((thread) => (thread.id === updated.id ? updated : thread)));
      setActive((current) => current && current.thread.id === updated.id ? { ...current, thread: updated } : current);
    }
    if (result.hotSwitch) return;
    const preferredId = activeIdRef.current;
    const list = await refreshThreads();
    if (preferredId && list.some((thread) => thread.id === preferredId)) {
      await openThread(preferredId);
    } else if (preferredId && list.length) {
      await openThread(list[0].id);
    } else if (preferredId) {
      clearActive();
    }
    // No previous thread means a new-conversation draft. Keep its workspace
    // and project parameters intact even if the model change restarts the host.
  }, [clearActive, openThread, refreshThreads]);

  const performModelSwitch = useCallback((threadId: string | undefined, selection: string, model?: string) => {
    const key = threadId || "draft";
    const version = (modelSwitchVersions.current.get(key) || 0) + 1;
    modelSwitchVersions.current.set(key, version);
    const profile = models?.profiles.find(row => row.selection === selection);
    if (profile) setPendingModels(current => ({ ...current, [key]: { ...profile, ...(model ? { model, name: model } : {}) } }));
    setModelBusy(true);
    const task = (async () => {
      try {
        const bridge = requireBridge();
        const result = model
          ? await switchCurrentModelForThread<ModelRestartResult>(bridge, threadId, selection, model)
          : await switchModelProfileForThread<ModelRestartResult>(bridge, threadId, selection);
        if (modelSwitchVersions.current.get(key) === version) await applyModelRestart(result);
      } catch (error) {
        if (modelSwitchVersions.current.get(key) === version) throw error;
      } finally {
        if (modelSwitchVersions.current.get(key) === version) {
          modelSwitchTasks.current.delete(key);
          setPendingModels(current => { const next = { ...current }; delete next[key]; return next; });
          setModelBusy(modelSwitchTasks.current.size > 0);
        }
      }
    })();
    modelSwitchTasks.current.set(key, task);
    return task;
  }, [applyModelRestart, models]);

  const switchModelProfile = useCallback((selection: string) =>
    performModelSwitch(active?.thread.id, selection), [active?.thread.id, performModelSwitch]);

  const switchCurrentModel = useCallback((model: string) =>
    performModelSwitch(active?.thread.id, active?.thread.modelSelection || models?.current?.selection || "", model),
    [active?.thread.id, active?.thread.modelSelection, models?.current?.selection, performModelSwitch]);

  const configureModelProvider = useCallback(async (provider: string, apiKey: string) => {
    setModelBusy(true);
    try {
      const snapshot = await requireBridge().setModelProviderKey<ModelSnapshot>(provider, apiKey);
      setModels(snapshot);
    } finally {
      setModelBusy(false);
    }
  }, []);

  const addModel = useCallback(async (input: AddModelInput) => {
    setModelBusy(true);
    try {
      const result = active?.thread.id
        ? await requireBridge().addModel<ModelRestartResult>(active.thread.id, { ...input })
        : await requireBridge().addModel<ModelRestartResult>({ ...input });
      await applyModelRestart(result);
    } finally {
      setModelBusy(false);
    }
  }, [active?.thread.id, applyModelRestart]);

  const deleteModel = useCallback(async (selection: string) => {
    setModelBusy(true);
    try {
      const result = await requireBridge().deleteModel<ModelRestartResult>(selection);
      await applyModelRestart(result);
    } finally {
      setModelBusy(false);
    }
  }, [applyModelRestart]);

  const setReasoning = useCallback(async (kind: string, value: string) => {
    if (!active?.thread.id) return;
    const selection = active.thread.modelSelection || models?.current?.selection || "";
    const model = active.thread.model || models?.current?.model || "";
    if (!selection || !model) return;
    setModelBusy(true);
    try {
      const result = await requireBridge().setReasoning<ReasoningUpdateResult>(
        active.thread.id,
        selection,
        model,
        kind,
        value,
      );
      setRuntime((current) => ({ ...current, ...(result.runtime ?? {}) }));
      setModels(result.models);
      if (result.thread) {
        const updated = result.thread;
        setThreads((current) => current.map((thread) => (thread.id === updated.id ? updated : thread)));
        setActive((current) => current && current.thread.id === updated.id ? { ...current, thread: updated } : current);
      }
    } finally {
      setModelBusy(false);
    }
  }, [active?.thread.id, active?.thread.model, active?.thread.modelSelection, models?.current?.model, models?.current?.selection]);

  const respondApproval = useCallback(async (item: TranscriptItem, choice: ApprovalDecision | boolean, feedback?: string) => {
    if (!active?.thread.id || !item.callId) return;
    const params = buildApprovalResponse(active.pendingApproval, item.callId, choice, feedback);
    if (params.threadId !== active.thread.id) {
      throw new Error("The pending approval belongs to a different thread. Reload the thread.");
    }
    await requireBridge().call("approval/respond", params);
  }, [active?.pendingApproval, active?.thread.id]);

  useEffect(() => {
    const bridge = getBridge();
    if (!bridge) {
      setError("Loom preload bridge is unavailable. The renderer started, but Electron did not expose window.loom.");
      setConnection("error");
      return;
    }

    const unsubscribe = bridge.onNotification((message) => {
      const params = message.params ?? {};
      if (message.method === "host/disconnected") {
        if (isLoomWebRuntime()) return; // WebAppGate reconnects without discarding the workspace.
        setConnection("error");
        setError("Loom Host stopped. Reopen Loom to reconnect.");
        return;
      }
      if (message.method === "runtime/updated") {
        const nextRuntime = params.runtime as InitializeResult["runtime"] | undefined;
        if (nextRuntime) setRuntime((current) => ({ ...current, ...nextRuntime }));
        return;
      }

      const nestedItem = params.item as Record<string, unknown> | undefined;
      const nestedTurn = params.turn as Record<string, unknown> | undefined;
      const nestedApproval = params.approval as Record<string, unknown> | undefined;
      const threadId = String(params.threadId ?? nestedItem?.threadId ?? nestedTurn?.threadId ?? nestedApproval?.threadId ?? "");
      const activeId = activeIdRef.current;
      if (message.method === "turn/pauseState") {
        threadReadCacheRef.current.delete(threadId);
        if (threadId === activeId) threadStateRevisionRef.current += 1;
        setThreads(current => current.map(thread => thread.id === threadId && thread.currentTurnId === params.turnId
          ? { ...thread, paused: Boolean(params.paused) } : thread));
        setActive(current => current?.thread.id === threadId && current.thread.currentTurnId === params.turnId
          ? { ...current, thread: { ...current.thread, paused: Boolean(params.paused) } } : current);
        return;
      }

      if (message.method === "thread/updated") {
        const incomingThread = params.thread as ThreadRecord | undefined;
        if (incomingThread) {
          const staleRunningAfterTerminalError = Boolean(
            terminalErrorTurnRef.current
            && String(incomingThread.currentTurnId ?? "") === terminalErrorTurnRef.current
            && threadIsRunning(incomingThread)
          );
          const completion = reconcileThreadCompletion(incomingThread, [], terminalTurnRef.current);
          const thread = staleRunningAfterTerminalError
            ? { ...incomingThread, status: "failed" }
            : completion.thread;

          threadReadCacheRef.current.delete(thread.id);
          const belongsInView = threadViewRef.current === "archived" ? Boolean(thread.archived) : !thread.archived;
          setThreads((current) => {
            const exists = current.some((entry) => entry.id === thread.id);
            if (!belongsInView) return current.filter((entry) => entry.id !== thread.id);
            if (exists) return current.map((entry) => (entry.id === thread.id ? thread : entry));
            return [thread, ...current];
          });
          if (thread.id === activeId) {
            const newlyTerminal = completion.terminal && (terminalTurnRef.current?.turnId !== completion.terminal.turnId
              || terminalTurnRef.current.threadId !== completion.terminal.threadId);
            terminalTurnRef.current = completion.terminal;
            threadStateRevisionRef.current += 1;
            setActive((current) => current && current.thread.id === thread.id ? { ...current, thread } : current);
            const running = threadIsRunning(thread);
            setTurnActive(running);
            if (running) setTurnStartedAt((current) => current ?? Date.now());
            else setTurnStartedAt(null);
            // A terminal snapshot may arrive even when turn/completed was lost.
            // Recover its final-item metadata as well as stopping the spinner.
            if (newlyTerminal) void refreshActiveThreadState().catch(() => {});
          }
        }
        return;
      }
      if (message.method === "thread/deleted") {
        const deletedId = String(params.threadId ?? "");
        threadReadCacheRef.current.delete(deletedId);
        setThreads((current) => current.filter((entry) => entry.id !== deletedId));
        if (deletedId && (deletedId === activeId || deletedId === openingThreadIdRef.current)) clearActive();
        return;
      }
      if (message.method === "turn/started") {
        const turn = params.turn as TurnRecord | undefined;
        if (turn && threadId) {
          setThreads((current) => current.map((entry) => {
            if (entry.id !== threadId
              || (entry.currentTurnId && entry.currentTurnId !== turn.id && entry.status === "running")
              || (entry.currentTurnId === turn.id && terminalStatus(entry.status))) return entry;
            return { ...entry, status: "running", paused: false, currentTurnId: turn.id };
          }));
        }
        if (turn && threadId === activeId) {
          if (terminalTurnRef.current?.threadId === threadId && terminalTurnRef.current.turnId === turn.id) return;
          threadStateRevisionRef.current += 1;
          activeTurnIdRef.current = turn.id;
          terminalErrorTurnRef.current = "";
          terminalTurnRef.current = null;
          threadReadCacheRef.current.delete(threadId);
          setActive((current) => current && current.thread.id === activeId
            ? {
                ...current,
                pendingApproval: null,
                thread: {
                  ...current.thread,
                  status: "running",
                  currentTurnId: turn.id,
                },
              }
            : current);
          setTurnActive(true);
          const stamp = Date.parse(String(turn.startedAt ?? ""));
          setTurnStartedAt(Number.isFinite(stamp) ? stamp : Date.now());
        }
        return;
      }
      if (message.method === "thread/started" && threadViewRef.current === "active") void refreshThreads("active");
      // Background conversations continue after navigation. Their turn events
      // must still retire or update the sidebar badge without reopening them.
      if (threadId && threadId !== activeId && message.method === "turn/completed") {
        const turn = params.turn as TurnRecord | undefined;
        if (turn) setThreads((current) => current.map((entry) => entry.id === threadId
          && (!entry.currentTurnId || entry.currentTurnId === turn.id)
          ? { ...entry, status: turn.status, paused: false, currentTurnId: turn.id }
          : entry));
        return;
      }
      if (threadId && threadId !== activeId && message.method === "approval/requested") {
        const approval = params.approval as PendingApproval | undefined;
        if (approval) setThreads((current) => current.map((entry) => entry.id === threadId
          && (!entry.currentTurnId || entry.currentTurnId === approval.turnId)
          ? { ...entry, status: "waiting_approval", currentTurnId: approval.turnId }
          : entry));
        return;
      }
      if (!activeId || threadId !== activeId) return;

      if (message.method === "context/updated") {
        const report = params.context as ContextReport | undefined;
        if (report) {
          setContext(report);
        }
        return;
      }

      if (message.method === "context/compaction") {
        const progress = params as unknown as ContextCompactionProgress;
        if (progress.threadId === activeId) setCompactionProgress(progress);
        return;
      }

      if (message.method === "item/started") {
        const item = params.item as TranscriptItem | undefined;
        if (item) {
          setTurnActive(true);
          setTurnStartedAt((current) => current ?? Date.now());
          setItems((current) => {
            const resolved = preservePendingUserIdentity(current, item);
            current = reconcilePendingUserMessage(current, resolved);
            const existing = indexedItemPosition(itemIndexRef.current, current, item.id);
            if (existing >= 0) return current;
            itemIndexRef.current.set(item.id, current.length);
            return [...current, resolved];
          });
        }
      } else if (message.method === "turn/modelActivity") {
        setModelActivity((current) => ({ turnId: String(params.turnId ?? ""), active: params.active === true,
          contentGapSeconds: Number(params.contentGapSeconds ?? 0),
          phase: typeof params.phase === "string" ? params.phase
            : current?.turnId === params.turnId ? current?.phase : undefined }));
      } else if (message.method === "item/delta") {
        const itemId = String(params.itemId ?? "");
        const delta = (params.delta ?? {}) as Record<string, unknown>;
        if (itemId) {
          pendingItemDeltasRef.current.set(
            itemId,
            mergeQueuedDelta(pendingItemDeltasRef.current.get(itemId), delta),
          );
          scheduleItemDeltaFlush();
        }
      } else if (message.method === "item/completed") {
        const completed = params.item as TranscriptItem | undefined;
        if (completed) {
          const queuedDelta = pendingItemDeltasRef.current.get(completed.id);
          pendingItemDeltasRef.current.delete(completed.id);
          setItems((current) => {
            const resolved = preservePendingUserIdentity(current, completed);
            current = reconcilePendingUserMessage(current, resolved);
            const index = indexedItemPosition(itemIndexRef.current, current, completed.id);
            if (index < 0) {
              itemIndexRef.current.set(completed.id, current.length);
              return [...current, resolved];
            }
            const next = [...current];
            const withQueuedDelta = queuedDelta ? mergeDelta(current[index], queuedDelta) : current[index];
            next[index] = { ...withQueuedDelta, ...resolved };
            return next;
          });
          if (completed.type === "approval" && completed.callId) {
            setActive((current) => current && current.pendingApproval?.callId === completed.callId
              ? { ...current, pendingApproval: null }
              : current);
          }

          if (itemIsTerminalTurnError(completed)) {
            setItems((current) => current.map((item) => item.threadId === completed.threadId && item.status === "sending"
              ? { ...item, status: "failed" } : item));
            // Some provider/transport failures terminate the worker by emitting
            // a durable ERROR item before (or, on broken upstreams, without)
            // TURN_COMPLETED. Treat that item as an authoritative terminal
            // boundary so the composer returns to normal send mode immediately.
            // Otherwise the next message is misrouted through turn/steer into a
            // dead turn and the red error remains the last visible state.
            const failedTurnId = String(completed.turnId ?? activeTurnIdRef.current ?? "").trim();
            terminalErrorTurnRef.current = failedTurnId || terminalErrorTurnRef.current;
            threadReadCacheRef.current.delete(activeId);
            setTurnActive(false);
            setTurnStartedAt(null);
            setThreads((current) => current.map((entry) => entry.id === activeId
              && (!failedTurnId || !entry.currentTurnId || entry.currentTurnId === failedTurnId)
              ? { ...entry, status: "failed", paused: false } : entry));
            setActive((current) => {
              if (!current || current.thread.id !== activeId) return current;
              if (
                failedTurnId
                && current.thread.currentTurnId
                && current.thread.currentTurnId !== failedTurnId
              ) return current;
              return {
                ...current,
                pendingApproval: null,
                turns: (current.turns ?? []).map((entry) => (
                  !failedTurnId || entry.id === failedTurnId
                    ? { ...entry, status: "failed" }
                    : entry
                )),
                thread: {
                  ...current.thread,
                  status: "failed",
                },
              };
            });
          }
        }
      } else if (message.method === "thread/resync") {
        void openThread(activeId);
      } else if (message.method === "approval/requested") {
        const approval = params.approval as PendingApproval | undefined;
        if (approval && approval.threadId === activeId) {
          setThreads((current) => current.map((entry) => entry.id === activeId
            && (!entry.currentTurnId || entry.currentTurnId === approval.turnId)
            ? { ...entry, status: "waiting_approval", currentTurnId: approval.turnId }
            : entry));
          setActive((current) => current && current.thread.id === activeId
            ? {
                ...current,
                pendingApproval: approval,
                thread: { ...current.thread, status: "waiting_approval" },
              }
            : current);
        }
      } else if (message.method === "turn/completed") {
        const turn = params.turn as TurnRecord | undefined;
        // A delayed completion from a previous turn must not stop a new turn
        // (or switch its composer from steer back to send).
        if (turn && activeTurnIdRef.current && turn.id !== activeTurnIdRef.current) return;
        // Keep a terminal-error guard for this turn until TURN_STARTED names a
        // genuinely new turn. Late/stale thread updates from the failed worker
        // must not resurrect steering mode after completion.
        threadStateRevisionRef.current += 1;
        flushPendingItemDeltas();
        setTurnActive(false);
        setTurnStartedAt(null);
        if (turn) {
          setThreads((current) => current.map((entry) => entry.id === activeId
            && (!entry.currentTurnId || entry.currentTurnId === turn.id)
            ? { ...entry, status: turn.status, paused: false, currentTurnId: turn.id }
            : entry));
          if (terminalStatus(turn.status)) terminalTurnRef.current = { threadId: activeId, turnId: turn.id, status: turn.status };
          setItems(current => settleCompletedTurnItems(current, turn));
          setActive((current) => current && current.thread.id === activeId
            ? {
                ...current,
                pendingApproval: null,
                turns: (current.turns ?? []).map((entry) => entry.id === turn.id ? { ...entry, ...turn } : entry),
                thread: {
                  ...current.thread,
                  status: turn.status as ThreadRecord["status"],
                  currentTurnId: turn.id,
                },
              }
            : current);
        }
        void refreshThreads();
      }
    });
    return unsubscribe;
  }, [clearActive, flushPendingItemDeltas, openThread, refreshThreads, scheduleItemDeltaFlush, refreshActiveThreadState]);

  useEffect(() => {
    if (!isLoomWebRuntime()) return;
    let disposed = false;
    const recovered = () => {
      void refreshThreads().catch(() => {});
      void refreshProjects();
      const threadId = activeIdRef.current;
      if (!threadId) return;
      // Notifications may have been missed while the relay was disconnected.
      threadReadCacheRef.current.delete(threadId);
      void readThread(threadId).then((result) => {
        if (disposed || activeIdRef.current !== threadId) return;
        applyThreadRead(result);
        setConnection("ready");
        setError("");
      }).catch(() => { /* A subsequent reconnect will retry reconciliation. */ });
    };
    window.addEventListener("loom:web-host-reconnected", recovered);
    return () => {
      disposed = true;
      window.removeEventListener("loom:web-host-reconnected", recovered);
    };
  }, [applyThreadRead, readThread, refreshThreads, refreshProjects]);

  useEffect(() => {
    let disposed = false;
    const bridge = getBridge();
    const saveUiNavigation = () => {
      try { sessionStorage.setItem("loom.ui-update.navigation", JSON.stringify({ threadId: activeIdRef.current })); } catch { /* Storage can be disabled. */ }
    };
    window.addEventListener("loom:ui-update-save", saveUiNavigation);
    void runStartup<InitializeResult, ThreadRecord>({
      connect: async () => {
        if (!bridge) {
          throw new Error("Loom preload bridge is unavailable. Check dist-electron/preload.cjs and BrowserWindow.webPreferences.preload.");
        }
        return await bridge.connect() as InitializeResult;
      },
      connected: (initialized) => {
        setRuntime(initialized.runtime ?? {});
        threadViewRef.current = "active";
        setThreadViewState("active");
        setStartupStage("library");
      },
      loadModels: () => refreshModels(),
      loadProjects: () => refreshProjects(),
      loadThreads: () => refreshThreads("active"),
      ready: () => setConnection("ready"),
      openFirst: (thread) => openThread(thread.id),
      openRequested: async () => {
        const requested = conversationFromHash(location.hash);
        let saved: { threadId?: string } | null = null;
        try {
          const value = sessionStorage.getItem("loom.ui-update.navigation");
          sessionStorage.removeItem("loom.ui-update.navigation");
          if (value) saved = JSON.parse(value);
        } catch { /* Use normal startup selection when storage is unavailable. */ }
        if (requested) { await openThread(requested); return true; }
        if (saved?.threadId === "") return true;
        const restored = saved?.threadId && conversationFromHash(`#thread=${saved.threadId}`);
        if (restored) { await openThread(restored); return true; }
        return false;
      },
      failed: (cause) => {
        setError(cause instanceof Error ? cause.message : String(cause));
        setConnection("error");
      },
      cancelled: () => disposed,
    });
    return () => {
      disposed = true;
      window.removeEventListener("loom:ui-update-save", saveUiNavigation);
    };
  }, [openThread, refreshModels, refreshProjects, refreshThreads]);

  useEffect(() => {
    // Launch loads the models itself. Polling and focus refreshes before it has
    // finished only add copies of the same catalogue and policy requests to a
    // Host that is still starting.
    if (connection !== "ready") return;
    const refreshIfVisible = () => {
      if (document.visibilityState !== "visible") return;
      void refreshModels(false).catch(() => {
        // The model manager preserves the last-known-good snapshot on transient
        // provider failures. Polling should therefore stay silent and retry on
        // the next TTL/focus boundary instead of surfacing background noise.
      });
    };
    const timer = window.setInterval(refreshIfVisible, MODEL_CATALOG_POLL_MS);
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [connection, refreshModels]);

  const activeModels = useMemo(
    () => {
      const snapshot = modelsForThread(models, active?.thread);
      const pending = pendingModels[active?.thread.id || "draft"];
      return snapshot && pending ? { ...snapshot, current: { ...pending, provider: pending.adapter } } : snapshot;
    },
    [active?.thread, models, pendingModels],
  );

  return useMemo(() => ({
    connection,
    startupStage,
    error,
    runtime,
    draftPermissionMode,
    models: activeModels,
    modelBusy,
    threads,
    projects,
    projectsSupported,
    projectsLoading,
    projectsError,
    threadView,
    threadCounts,
    active,
    openingThreadId,
    loadingOlderTurns,
    hasOlderTurns: Boolean(active?.hasMoreTurns),
    items,
    turnActive,
    turnStartedAt,
    modelActivity,
    context,
    compacting,
    compactionProgress,
    compactContext,
    refreshContext,
    openThread,
    prefetchThread,
    loadOlderTurns,
    newThread,
    createEmptyThread,
    renameThread,
    archiveThread,
    deleteThread,
    forkThread,
    setThreadView,
    refreshProjects,
    refreshThreads,
    refreshModels,
    refreshActiveThreadState,
    createProject,
    renameProject,
    setProjectInstructions,
    removeProject,
    send,
    interrupt,
    setPaused,
    setPermissionMode,
    switchModelProfile,
    switchCurrentModel,
    configureModelProvider,
    addModel,
    deleteModel,
    setReasoning,
    respondApproval,
  }), [
    active,
    addModel,
    archiveThread,
    compacting,
    compactionProgress,
    compactContext,
    connection,
    startupStage,
    context,
    configureModelProvider,
    deleteModel,
    deleteThread,
    error,
    forkThread,
    interrupt,
    setPaused,
    items,
    modelBusy,
    activeModels,
    newThread,
    createEmptyThread,
    openThread,
    openingThreadId,
    loadingOlderTurns,
    prefetchThread,
    loadOlderTurns,
    projects,
    projectsSupported,
    projectsLoading,
    projectsError,
    createProject,
    refreshContext,
    refreshModels,
    refreshActiveThreadState,
    refreshProjects,
    refreshThreads,
    removeProject,
    renameProject,
    setProjectInstructions,
    renameThread,
    respondApproval,
    runtime,
    draftPermissionMode,
    send,
    setPermissionMode,
    setReasoning,
    setThreadView,
    switchCurrentModel,
    switchModelProfile,
    threadCounts,
    threads,
    threadView,
    turnActive,
    turnStartedAt,
    modelActivity,
  ]);
}
