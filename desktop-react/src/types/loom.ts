export type ThreadStatus =
  | "idle"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "limit_reached";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ProjectRecord {
  id: string;
  name: string;
  root: string;
  instructions?: string;
  threadCount: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface ProjectListResult {
  projects: ProjectRecord[];
  unfiledThreadCount: number;
}

/** One file staged for the next message, as the composer knows it. */
export interface Attachment {
  id: string;
  name: string;
  path: string;
  size: number;
  isImage: boolean;
  previewUrl?: string;
}

export interface ThreadRecord {
  toolSelection?: string[] | null;
  paused?: boolean;
  id: string;
  /** Empty when no project claims this thread's workspace. */
  projectId?: string;
  /** Persisted owner of this child session; null for a top-level conversation. */
  parentThreadId?: string | null;
  /** Internal delegated session, distinct from a user-created conversation branch. */
  agentRole?: string | null;
  branchSourceMessageId?: string | null;
  branchReportedAt?: string | null;
  title: string;
  /** True only for a committed manual/model title, never the neutral provisional label. */
  customTitle?: boolean;
  /** Server-owned title lifecycle; pending/fallback labels are intentionally non-semantic. */
  titleSource?: "manual" | "auto" | "pending" | "fallback" | string;
  autoTitlePending?: boolean;
  autoTitleFallback?: boolean;
  workspace: string;
  permissionMode: string;
  modelSelection?: string | null;
  model?: string | null;
  modelProvider?: string | null;
  modelBaseUrl?: string | null;
  modelVision?: boolean | null;
  reasoning?: { kind: string; value: string } | null;
  status: ThreadStatus | string;
  currentTurnId?: string | null;
  createdAt: string;
  updatedAt: string;
  active?: boolean;
  archived?: boolean;
  usage?: Usage;
  /** Its latest turn was spoken in 建造 mode (the Host's record of the mode). */
  weave?: boolean;
}

export interface TranscriptItem {
  id: string;
  threadId: string;
  turnId?: string | null;
  type: "user_message" | "assistant_message" | "tool_call" | "process" | "file_edit" | "approval" | "error" | string;
  status?: string;
  text?: string;
  /** Provider-exposed reasoning text/summary, separate from the assistant answer. */
  reasoning?: string;
  /** Runtime origin for user messages, e.g. "user" or same-turn "steering". */
  source?: string;
  /** Stable client id for same-turn steering input. */
  inputId?: string;
  /** Original user submission time; steering may be consumed later at a safe boundary. */
  submittedAt?: string;
  /** Renderer identity retained when a pending send receives its server id. */
  clientMessageId?: string;
  /** Local attachment metadata shown while the server stages durable copies. */
  optimisticAttachments?: { path: string; name: string }[];
  /** Runtime-authored assistant phase. Never infer finality from transcript order. */
  phase?: "commentary" | "final_answer" | string;
  /** True when Loom supplied a safe progress preamble for a tool-only model response. */
  runtimeAuthored?: boolean;
  /** Stable model-step identity used to correlate the terminal answer. */
  stepId?: string | null;
  toolName?: string;
  callId?: string;
  arguments?: unknown;
  content?: string;
  stdout?: string;
  stderr?: string;
  diff?: string;
  paths?: string[];
  reason?: string;
  error?: string;
  effect?: string;
  /** Approval items: the decisions this request honors, and what "remember" would cover. */
  availableDecisions?: ApprovalDecision[];
  proposedPrefixRule?: string[] | null;
  sessionScope?: ApprovalSessionScope | null;
  ruleSandbox?: "policy" | "unsandboxed" | null;
  retryReason?: string | null;
  sandboxDenial?: SandboxDenialInfo | null;
  updatedAt?: string;
  createdAt?: string;
  [key: string]: unknown;
}

/**
 * accept                one time, this call only
 * acceptForSession      also remember a command prefix (exec) or the tool for this session
 * acceptWithPrefixRule  also save the command prefix for this project
 * decline               refuse; the reviewer may say why
 */
export type ApprovalDecision = "accept" | "acceptForSession" | "acceptWithPrefixRule" | "decline";

/** What an `acceptForSession` would remember, read by the runtime from the waiting call. */
export interface ApprovalSessionScope {
  kind: "prefix" | "tool" | "command";
  prefix?: string[];
  tool?: string;
}

/** Why the OS sandbox stopped a command, when it did. */
export interface SandboxDenialInfo {
  kind: string;
  /** The command never got going, so running it again cannot repeat a side effect. */
  startup: boolean;
  detail: string;
  program: string;
  path: string;
  /** The one-time administrator command that fixes it, when there is one. */
  remediation: string;
}

export interface PendingApproval {
  /** Durable correlation id. Null means display-only legacy state; responses fail closed. */
  requestId: string | null;
  threadId: string;
  turnId: string | null;
  /** The tool item under review, matching Codex approval itemId semantics. */
  itemId: string;
  /** Loom-only transcript affordance; not the runtime item being approved. */
  approvalItemId: string;
  callId: string;
  requestType: "toolExecution" | string;
  /** Loom lifecycle stage extension; distinct from Codex command-approval `kind`. */
  approvalStage: string;
  /** Loom lifecycle extension; Codex v2 command approval has no retryReason field. */
  retryReason: string | null;
  startedAtMs: number;
  toolName: string;
  arguments: unknown;
  effect: string;
  reason: string;
  permissionMode: string | null;
  networkApprovalContext: Record<string, unknown> | null;
  availableDecisions: ApprovalDecision[];
  /** The command prefix `acceptWithPrefixRule` would save; null when none is safe to offer. */
  proposedPrefixRule?: string[] | null;
  sessionScope?: ApprovalSessionScope | null;
  /** Whether a remembered rule runs the command in the sandbox or outside it. */
  ruleSandbox?: "policy" | "unsandboxed" | null;
  sandboxDenial?: SandboxDenialInfo | null;
}

export interface TurnRecord {
  id: string;
  threadId: string;
  status: string;
  items: TranscriptItem[];
  usage?: Usage;
  startedAt?: string | null;
  completedAt?: string | null;
  finalText?: string;
  /** Authoritative model step that completed the turn. */
  finalStepId?: string | null;
  /** Authoritative transcript item for the final user-visible answer. */
  finalItemId?: string | null;
}

export interface ThreadReadResult {
  thread: ThreadRecord;
  turns: TurnRecord[];
  /** Whether durable transcript turns exist before the returned window. */
  hasMoreTurns?: boolean;
  /** First turn in the returned window, used as an exclusive older-history cursor. */
  oldestTurnId?: string | null;
  pendingApproval?: PendingApproval | null;
  finalText?: string;
  error?: string;
}

export type ContextSegmentKey = "conversation" | "toolSchemas" | "free";

export interface ContextSegment {
  key: ContextSegmentKey;
  tokens: number;
}

/** What the model had to give up to make the last request fit. */
export interface ContextPressure {
  schemaMode: string;
  toolsOmitted: string[];
  toolOutputsReduced: number;
  toolOutputsCollapsed: number;
  userMessagesTruncated: number;
  /** Tool results were collapsed: the agent can no longer read its own output. */
  blinded: boolean;
}

export interface ContextReport {
  threadId?: string;
  windowTokens: number | null;
  effectiveWindowTokens: number | null;
  inputBudgetTokens: number | null;
  budgetBasis?: "model" | "observed" | "working" | "unknown";
  workingContextTokens?: number | null;
  workingInputBudgetTokens?: number | null;
  outputReserveTokens: number;
  autoCompactTokens: number | null;
  toolOutputTokenLimit: number;
  windowKnown: boolean;
  limitsSource: string;
  usedTokens: number;
  usedPercent: number | null;
  freeTokens: number | null;
  accounting: string;
  messageCount: number;
  segments: ContextSegment[];
  pressure: ContextPressure;
  compactions: number;
  lastCompactedAt: string;
  measuredAt: string;
  /** True after compaction until the next real model request replaces the estimate. */
  measurementPending?: boolean;
}

export interface ContextCompactionProgress {
  threadId: string;
  operationId: string;
  status: "started" | "running" | "completed" | "failed";
  stage: "queued" | "preparing" | "summarizing" | "completed" | "failed" | string;
  message: string;
  error?: string;
  startedAt: string;
  updatedAt: string;
}

export interface ModelReasoningOption {
  value: string;
  label: string;
  description: string;
  advanced: boolean;
}

export interface ModelReasoningState {
  kind: "openai-effort" | "minimax-thinking" | string;
  value: string;
  defaultValue: string;
  options: ModelReasoningOption[];
  source: string;
}

export interface ModelProfile {
  accessState?: "personal" | "allowed" | "denied" | "unknown" | "not-listed" | "signed-out";
  catalogState?: "available" | "pending-removal" | "retired" | "unknown";
  catalogAvailable?: boolean;
  catalogMessage?: string;
  authMode?: string;
  personalConnection?: { adapter: "openai" | "openai-compatible"; baseUrl: string };
  selection: string;
  id: string;
  kind: "builtin" | "saved";
  name: string;
  adapter: string;
  baseUrl: string;
  model: string;
  groupId?: string;
  groupName?: string;
  groupOrder?: number;
  family?: string;
  protocol?: string;
  configured?: boolean;
  setupOnly?: boolean;
  statusMessage?: string;
  available?: boolean;
  catalogSource?: "provider" | "fallback" | "saved" | "runtime" | string;
  vision?: boolean | null;
  imageInput?: { supported: boolean | null; source: string };
  reasoning?: ModelReasoningState | null;
}

export interface CurrentModel extends ModelProfile {
  provider: string;
}

export interface ModelSnapshot {
  catalogMetadataError?: string;
  catalogSync?: { providers: Array<{ groupId: string; state: "synced" | "stale" | "unavailable" | "unsupported"; lastSuccess: number | null; lastAttempt: number | null; message?: string }> };
  policySync?: { state: "fresh" | "stale" | "unavailable"; checkedAt?: number };
  primary: ModelProfile;
  profiles: ModelProfile[];
  activeModelId: string | null;
  current: CurrentModel | null;
  recentModels: string[];
  catalogRefreshedAt?: number;
  catalogTtlMs?: number;
}

export interface AddModelInput {
  name: string;
  adapter: "openai" | "openai-compatible";
  baseUrl: string;
  model: string;
  apiKey: string;
  vision?: boolean | null;
  imageInput?: { supported: boolean | null; source: string };
}

export interface EditModelInput extends AddModelInput {
  selection: string;
}

export interface ModelTestResult {
  ok: boolean;
  selection: string;
  status: number;
  latencyMs: number;
  endpoint: string;
  model: string;
  modelListed: boolean;
  discoveredModels: number;
  capabilities: {
    chat: boolean;
    streaming: boolean;
    vision: boolean | null;
    reasoning: boolean;
  };
}

export interface StickerPreferences {
  schema?: "ai_ledger_chat_expression_preferences_v2" | string;
  frequency: number;
  intensity: number;
  maxPerReply: number;
  repeatCount: number;
}

export interface LoomAppearanceSettings {
  scale?: "90" | "100" | "110" | "120" | "130";
  density?: "compact" | "comfortable" | "spacious";
  reducedMotion?: boolean;
  conversationWidth?: "focused" | "balanced" | "wide";
  sidebarWidth?: "compact" | "standard" | "wide";
  inspectorWidth?: "compact" | "standard" | "wide";
  chatFontSize?: number;
  messageLineHeight?: "compact" | "comfortable" | "relaxed";
  ambientEffects?: boolean;
  codeFont?: string;
  codeFontSize?: number;
  codeLineHeight?: "compact" | "comfortable" | "relaxed";
  codeWrap?: boolean;
}

export interface LoomShortcutSettings {
  newConversation?: string;
  searchConversations?: string;
  openSettings?: string;
  focusComposer?: string;
  toggleSidebar?: string;
  toggleInspector?: string;
  toggleTerminal?: string;
  attachFiles?: string;
  stopTask?: string;
}

export interface LoomTerminalSettings {
  shell?: "powershell" | "cmd" | "git-bash" | "wsl";
  encoding?: "utf-8" | "system";
  commandTimeoutSeconds?: number;
  preserveBackgroundProcesses?: boolean;
}

export interface LoomBrowserSettings {
  mode?: "auto" | "local-launch" | "cdp-attach" | "extension" | "embedded";
  cdpUrl?: string;
  preferredEngine?: "edge" | "chrome" | "system";
  persistSessions?: boolean;
  modelSelectsConnection?: boolean;
  allowPrivateNetworks?: boolean;
}

export interface LoomComputerSettings {
  verifyActions?: boolean;
  screenshotQuality?: "fast" | "balanced" | "high";
}

export interface LoomPrivacySettings {
  telemetry?: boolean;
  crashReports?: boolean;
}

export type ProgressFeedbackMode = "quiet" | "balanced" | "detailed";

export interface LoomSettings {
  schemaVersion: number;
  capabilities: {
    computerUse?: boolean;
    browserUse?: boolean;
    webSearch?: boolean;
    mcp?: boolean;
    skills?: boolean;
    toolSearch?: boolean;
    codeMode?: boolean;
    processRuntime?: boolean;
    attachments?: boolean;
    stickers?: boolean;
    [key: string]: boolean | undefined;
  };
  appearance?: LoomAppearanceSettings;
  agent?: { progressFeedback?: ProgressFeedbackMode };
  shortcuts?: LoomShortcutSettings;
  terminal?: LoomTerminalSettings;
  browser?: LoomBrowserSettings;
  computer?: LoomComputerSettings;
  privacy?: LoomPrivacySettings;
}

export interface ModelRestartResult {
  initialization: InitializeResult;
  models: ModelSnapshot;
  hotSwitch?: boolean;
  thread?: ThreadRecord;
}

export interface ReasoningUpdateResult {
  runtime: InitializeResult["runtime"];
  models: ModelSnapshot;
  thread?: ThreadRecord;
}

export interface InitializeResult {
  protocolVersion: number;
  serverInfo: { name: string; version: string };
  capabilities: Record<string, unknown>;
  runtime: {
    model?: string;
    defaultWorkspace?: string;
    defaultPermissionMode?: string;
    permissionModes?: string[];
    reasoning?: { kind: string; value: string } | null;
    stickerPreferences?: StickerPreferences | null;
    settings?: LoomSettings;
    capabilityStatus?: Record<string, Record<string, unknown>>;
    registeredToolCount?: number;
    exposedToolCount?: number;
    attachments?: {
      images?: boolean;
      files?: boolean;
      maxCount?: number;
      maxImageBytes?: number;
      maxFileBytes?: number;
    };
    activeThreadIds?: string[];
    taskErrors?: Record<string, string>;
  };
}

/**
 * What a phone last reported about itself: what it is and what it lets Loom do. Nothing in it tells one handset from
 * another of the same model. A phone that has not said yet, or an older app, has none of it.
 */
export interface PhoneInfo {
  manufacturer?: string;
  brand?: string;
  model?: string;
  android?: string;
  /** Set on HarmonyOS only, which calls itself Android. */
  harmony?: string;
  sdk?: number;
  rom?: string;
  abi?: string;
  app_version?: string;
  app_build?: number;
  build_source?: string;
  webview?: string;
  screen?: string;
  refresh_hz?: number;
  locale?: string;
  notifications?: boolean;
  battery_unrestricted?: boolean;
  stay_connected?: boolean;
  app_lock?: boolean;
  /** The app's last crash: seconds, and its stack. */
  crash_at?: number;
  crash?: string;
  /** Seconds, set by the account. */
  reported_at?: number;
}

/** Everything this account has connected with, for the device pages. */
export interface AccountDevices {
  computers: Array<{ id: string; name: string; platform: string; version: string; last_seen_at: number; online: boolean }>;
  phones: Array<{ id: string; name: string; created_at: number; last_used_at: number; online: boolean; current: boolean; info?: PhoneInfo }>;
  history: Array<{ id: string; name: string; created_at: number; removed_at: number; info?: PhoneInfo }>;
  /** Set by the computer's own Host. */
  thisComputer?: string;
}
