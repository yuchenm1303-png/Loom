import type { BuildBranch } from "./BuildBranches";
import { Roll } from "../components/RollText";
import { NavCapsule } from "./NavCapsule";
import { BuildTab, ChatTab, MoreTab, NowTab, ProjectsTab } from "./tabIcons";
import { ThreadHandoffPanel } from "../components/ThreadHandoffPanel";
import { useHandoffNavigation } from "../state/useHandoffNavigation";
import { AnimatedFold } from "../motion/AnimatedFold";
import { MorphText, MotionRows, MotionValue, Swap } from "./MotionRows";
import { TickText } from "../components/TickText";
import { agentRoleName } from "../components/agentPeek";
import { PRESS_EVENT, playEntrance } from "./motion";
import { ago } from "./ago";
import { ApprovalRules } from "./ApprovalRules";
import { Extensions } from "./Extensions";
import { Memories } from "./Memories";
import { PhoneRows, UpdateNotice, phoneLine } from "./PhoneSettings";
import { Sheet, useLatchedWhile } from "./Sheet";
import { recordSendOrigin } from "../sendFlight";
import { memo, startTransition, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { useChoice } from "./useChoice";
import { afterNextPaint } from "../state/afterNextPaint";
import { MAX_ATTACHMENTS } from "./attachmentQueue";
import { AttachmentTray } from "./AttachmentTray";
import { MobileProjects, ProjectReadStatus, ProjectRefresh, SearchField, type Library } from "./MobileProjects";
import { MobileBuildPanel } from "./MobileBuildPanel";
import { PhoneCompanion, showCompanion, useCompanionShown } from "./companion";
import { searchThreads, threadOutcome } from "./mobileProjectState";
import { Drafts, placeToStart, readLastPlace, writeLastPlace, type Place } from "./drafts";
import { conversationGives, Room } from "./Room";
import { SteadyPage, useAtRest } from "./steadyList";
import { whenStill } from "./still";
import {
  Activity,
  Archive,
  ArchiveRestore,
  ArrowDown,
  Blocks,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Ellipsis,
  ExternalLink,
  FolderOpen,
  GitFork,
  History,
  Laptop,
  Layers,
  LogOut,
  MessagesSquare,
  Monitor,
  Pause,
  Play,
  Plus,
  RotateCw,
  Send,
  ShieldCheck,
  Sparkles, Trash2,
  Square,
  WifiOff,
} from "../components/icons";
import { Transcript } from "../components/Transcript";
import { TranscriptScrollController } from "../components/TranscriptScrollController";
import { RETAIN } from "../motion/tokens";
import { isResolvedApproval, useLeavingItems } from "../components/leavingItems";
import { useReducedMotion } from "../motion/useReducedMotion";
import { useMotionPresence } from "../motion/useMotionPresence";
import { useLoom } from "../state/useLoom";
import type { AccountDevices, ApprovalDecision, ProjectRecord, ThreadRecord, TranscriptItem } from "../types/loom";
import {
  cancelPairing,
  confirmBiometric,
  fetchAccountDevices,
  onIncoming,
  onPairing,
  onShellState,
  pickMobileFiles,
  uploadMobileFile,
  readConnectionLog,
  readShellState,
  reportBusyThreads,
  selectDevice,
  startPairing,
  takeIncoming,
  unpair,
  type ConnectionEvent,
  type Incoming,
  type PairingProgress,
  type ShellDevice,
  type ShellState,
} from "./mobileBridge";

type Loom = ReturnType<typeof useLoom>;
type Tab = "now" | "chat" | "build" | "projects" | "more";
type Space = "chat" | "build";
type CachedThread = Pick<ThreadRecord, "id" | "title" | "status" | "createdAt" | "updatedAt" | "workspace" | "weave" | "projectId">;

const WEB_URL = "https://loom.smirel.com";
const THREAD_CACHE_KEY = "loom.mobile.threads";
const THREAD_CACHE_LIMIT = 30;
/** A name in Latin letters keeps a space to the Chinese around it. */
const spaced = (name: string) => name.replace(/^(?=[!-~])/, " ").replace(/([!-~])$/, "$1 ");
const ICON = { size: 20, strokeWidth: 1.75 } as const;
/** A blip is not news: the banner waits this long, and a reconnect usually beats it. */
const OFFLINE_NOTICE_MS = 3000;
/** The newest conversations are read before they are asked for, once the list has been still this long. */
const READ_AHEAD = 3;
const READ_AHEAD_AFTER_MS = 600;
const VISIT_AHEAD_MS = 250;
/** A conversation has covered the pages by now (it slides for --loom-dur-panel), however late its first frame was. */
const COVERED_AFTER_MS = 1000;

const MODE_COPY: Record<string, { name: string; hint: string }> = {
  "read-only": { name: "只读", hint: "只看不改" },
  approval: { name: "需确认", hint: "每次操作都问你" },
  workspace: { name: "工作区", hint: "项目内自动执行，越界才问" },
  "full-access": { name: "完全访问", hint: "不再询问，电脑上的一切都可操作" },
};

const TABS: ReadonlyArray<{ key: Tab; label: string; icon: typeof NowTab }> = [
  { key: "now", label: "现在", icon: NowTab },
  { key: "chat", label: "对话", icon: ChatTab },
  { key: "build", label: "建造", icon: BuildTab },
  { key: "projects", label: "项目", icon: ProjectsTab },
  { key: "more", label: "更多", icon: MoreTab },
];

/** The last folder of a computer path: what a person calls the project. */
function placeOf(path: unknown): string {
  return String(path ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
}

function threadBusy(thread: ThreadRecord): boolean {
  return thread.status === "running" || thread.status === "waiting_approval";
}

/** True once the value has stayed true for a while; false again at once. */
function useHeld(value: boolean, delayMs: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!value) { setHeld(false); return; }
    const timer = window.setTimeout(() => setHeld(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs, value]);
  return held;
}

function connectionEventText(entry: ConnectionEvent): string {
  const code = entry.detail.split(" ")[0];
  if (entry.event === "connected") return "已连接";
  if (entry.event === "computer-online") return "电脑上线";
  if (entry.event === "computer-offline") return "电脑离线";
  if (entry.event === "network") return "网络切换，重新连接";
  if (entry.event === "rest") return "切到后台较久，已暂停连接";
  if (entry.event === "refused") return "服务器拒绝了这次登录刷新";
  if (entry.event === "failed") return entry.detail === "401" || entry.detail === "403" ? "登录需要刷新" : "连不上服务器";
  if (code === "1012" || code === "1001") return "服务器更新，自动重连";
  if (code === "4401") return "登录需要刷新";
  if (code === "1013") return "网络太慢，连接被重置";
  return "连接中断";
}

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function readCachedThreads(): CachedThread[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(THREAD_CACHE_KEY) || "[]") as unknown;
    return Array.isArray(parsed) ? parsed as CachedThread[] : [];
  } catch {
    return [];
  }
}

function writeCachedThreads(threads: ThreadRecord[]): void {
  const kept = threads.slice(0, THREAD_CACHE_LIMIT).map(({ id, title, status, createdAt, updatedAt, workspace, weave, projectId }) => ({ id, title, status, createdAt, updatedAt, workspace, weave, projectId }));
  try { window.localStorage.setItem(THREAD_CACHE_KEY, JSON.stringify(kept)); } catch {}
}

/** Makes its own room in the flow, and gives it back the same way. */
function Fold({ open, children }: { open: boolean; children: ReactNode }) {
  return <AnimatedFold open={open} className="m-fold">{children}</AnimatedFold>;
}

function Skeleton({ rows }: { rows: number }) {
  return <div className="m-skeleton" aria-hidden="true">{Array.from({ length: rows }, (_, index) => <i key={index} />)}</div>;
}

function Pair({ removed }: { removed: boolean }) {
  const [progress, setProgress] = useState<PairingProgress | null>(null);
  useEffect(() => onPairing(setProgress), []);
  const claimed = progress?.state === "claimed" ? progress : null;
  if (claimed) {
    return (
      <main className="m-pair is-confirming" key="confirm" aria-live="polite">
        <div className="m-pair-center">
          <p className="m-eyebrow">已识别「{claimed.deviceName || "这台电脑"}」</p>
          <strong className="m-confirm-code" aria-label={claimed.confirmCode}>
            {claimed.confirmCode.split("").map((digit, index) => <span aria-hidden="true" key={index}>{digit}</span>)}
          </strong>
          <h1>在电脑上点「允许」</h1>
          <p>先确认电脑显示的是同一个数字。</p>
          <p className="m-waiting"><RotateCw size={15} strokeWidth={1.75} spinning /> 等待电脑确认</p>
        </div>
        <button type="button" className="m-button" onClick={cancelPairing}>取消</button>
      </main>
    );
  }
  return (
    <main className="m-pair" key="start">
      <div className="m-pair-center">
        <img className="m-logo" src={`${import.meta.env.BASE_URL}loom-icon.png`} alt="" />
        <h1>连接你的电脑</h1>
        <p>{removed ? "这部手机已在电脑上被移除，重新配对后才能继续使用。" : "手机发消息，电脑照常工作。"}</p>
        <ol className="m-pair-steps">
          <li>在电脑上打开 Loom</li>
          <li>进入「设置 › 设备」，点「添加手机」</li>
          <li>扫描电脑上的二维码</li>
        </ol>
      </div>
      <Fold open={progress?.state === "failed"}>
        <p className="m-alert" role="alert"><CircleAlert size={16} strokeWidth={1.75} />{progress?.state === "failed" ? progress.message : ""}</p>
      </Fold>
      <button type="button" className="m-button is-primary" onClick={startPairing}>扫描二维码</button>
    </main>
  );
}

type OpenThread = (thread: ThreadRecord) => void;

/** One conversation. The list is read again every half minute and on every event; a row that says the same is not drawn again. */
function ThreadRow({ thread, draft, onOpen }: { thread: ThreadRecord; draft?: boolean; onOpen: OpenThread }) {
  const outcome = threadOutcome(thread);
  const state = thread.status === "waiting_approval" ? "wait" : thread.status === "running" ? "run" : outcome?.bad ? "bad" : "idle";
  const meta = [draft ? "草稿" : "", placeOf(thread.workspace), state === "wait" || state === "run" ? "" : [outcome && !outcome.bad ? outcome.text : "", ago(thread.updatedAt)].filter(Boolean).join(" · ")].filter(Boolean).join(" · ");
  const latest = useRef(thread);
  latest.current = thread;
  const open = useCallback(() => onOpen(latest.current), [onOpen]);
  const badge = state === "wait" ? "等你批准" : state === "run" ? (thread.weave ? "建造中" : "工作中") : state === "bad" ? outcome?.text ?? "" : "";
  return <RowFace id={thread.id} title={thread.title || "新对话"} meta={meta} state={state} badge={badge} onOpen={open} />;
}

const RowFace = memo(function RowFace({ id, title, meta, state, badge, onOpen }: { id: string; title: string; meta: string; state: "wait" | "run" | "bad" | "idle"; badge: string; onOpen(): void }) {
  return (
    <button type="button" className="m-row" data-thread={id} onClick={onOpen}>
      <span className={`m-dot is-${state}`} aria-hidden="true" />
      <span className="m-row-text"><strong><MorphText text={title} /></strong>{meta ? <small>{meta}</small> : null}</span>
      {badge ? <span className={`m-badge is-${state}`}><MotionValue value={state}>{badge}</MotionValue></span> : null}
    </button>
  );
});

function Group({ title, tone, children }: { title?: ReactNode; tone?: "wait" | "run"; children: ReactNode }) {
  return (
    <section className="m-group">
      {title ? <h2 className={tone ? `is-${tone}` : undefined}>{title}</h2> : null}
      <div className="m-rows">{children}</div>
    </section>
  );
}

function Empty({ icon, title, hint }: { icon: ReactNode; title: string; hint?: string }) {
  return <div className="m-empty"><span className="m-empty-icon" aria-hidden="true">{icon}</span><strong>{title}</strong>{hint ? <p>{hint}</p> : null}</div>;
}

// The tabs are all there, all the time, and an answer arrives word by word: each of them is drawn again only when
// something it shows has changed, never because the conversation over it has, or the tab bar under it.
const Now = memo(function Now({ threads, drafted, onOpen }: { threads: ThreadRecord[]; drafted: ReadonlySet<string>; onOpen: OpenThread }) {
  const waiting = threads.filter((thread) => thread.status === "waiting_approval");
  // By age: everything a task does makes it the latest one, and two that work side by side would change places all the time.
  const running = threads.filter((thread) => thread.status === "running").sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
  const recent = threads.filter((thread) => !threadBusy(thread)).slice(0, 8);
  if (!threads.length) return <Empty icon={<MessagesSquare size={24} strokeWidth={1.5} />} title="还没有对话" hint="发一个任务，电脑就会开始工作。" />;
  // A thread changes group as it works: it folds out of one and into the other, and an emptied group folds with it.
  return (
    <>
      <AnimatedFold open={waiting.length > 0} appear={false}>
        <section className="m-group">
          <h2 className="is-wait">需要你 · <TickText value={String(waiting.length)} /></h2>
          <div className="m-wait-list">
            <MotionRows items={waiting} itemKey={(thread) => thread.id}>{(thread) => (
              <button type="button" className="m-wait-card" data-thread={thread.id} onClick={() => onOpen(thread)}>
                <span className="m-tile is-wait" aria-hidden="true"><ShieldCheck size={19} strokeWidth={1.75} /></span>
                <span className="m-row-text"><strong><MorphText text={thread.title || "新对话"} /></strong><small>{[placeOf(thread.workspace), "有操作等你确认"].filter(Boolean).join(" · ")}</small></span>
                <span>查看</span>
              </button>
            )}</MotionRows>
          </div>
        </section>
      </AnimatedFold>
      <AnimatedFold open={running.length > 0} appear={false}>
        <Group title={<>运行中 · <TickText value={String(running.length)} /></>} tone="run">
          <MotionRows items={running} itemKey={(thread) => thread.id}>{(thread) => <ThreadRow thread={thread} draft={drafted.has(thread.id)} onOpen={onOpen} />}</MotionRows>
        </Group>
      </AnimatedFold>
      <AnimatedFold open={recent.length > 0} appear={false}>
        <Group title="最近"><MotionRows items={recent} itemKey={(thread) => thread.id}>{(thread) => <ThreadRow thread={thread} draft={drafted.has(thread.id)} onOpen={onOpen} />}</MotionRows></Group>
      </AnimatedFold>
    </>
  );
});

function deviceIcon(device: ShellDevice) {
  return String(device.platform ?? "").startsWith("darwin") ? <Laptop {...ICON} /> : <Monitor {...ICON} />;
}

function Offline({ shell, cached }: { shell: ShellState; cached: CachedThread[] }) {
  const others = shell.devices.filter((device) => device.id !== shell.deviceId);
  return (
    <>
      <div className="m-offline">
        <span aria-hidden="true"><WifiOff size={22} strokeWidth={1.5} /></span>
        <h2>连不上{shell.deviceName || "这台电脑"}</h2>
        <p>它可能休眠、断网，或者退出了 Loom。任务现在的状态，要等它回来才能确认。</p>
        <button type="button" className="m-button" onClick={() => selectDevice(shell.deviceId)}>重新连接</button>
      </div>
      {others.length ? (
        <Group title="切换到其他电脑">
          {others.map((device) => (
            <button type="button" className="m-row" key={device.id} onClick={() => device.id && selectDevice(device.id)}>
              <span className="m-tile" aria-hidden="true">{deviceIcon(device)}</span>
              <span className="m-row-text"><strong>{device.name || "Loom 电脑"}</strong><small>在线 · 点按切换</small></span>
              <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
            </button>
          ))}
        </Group>
      ) : null}
      {cached.length ? (
        <Group title="离线前看到的">
          {cached.slice(0, 6).map((thread) => (
            <div className="m-row is-static" key={thread.id}>
              <span className="m-dot is-idle" aria-hidden="true" />
              <span className="m-row-text"><strong>{thread.title || "新对话"}</strong></span>
              <small>{ago(thread.updatedAt)}</small>
            </div>
          ))}
        </Group>
      ) : null}
    </>
  );
}

type Choice = ReturnType<typeof useChoice>;

function Controls({ open, loom, online, mode: modeChoice, error, onError, onClose }: { open: boolean; loom: Loom; online: boolean; mode: Choice; error: string; onError(message: string): void; onClose(): void }) {
  const thread = loom.active?.thread;
  const mode = modeChoice.value;
  const modes = loom.runtime.permissionModes?.length ? loom.runtime.permissionModes : Object.keys(MODE_COPY);
  const [query, setQuery] = useState("");
  const current = loom.models?.current;
  const reasoning = current?.reasoning;
  const fail = (cause: unknown) => onError(cause instanceof Error ? cause.message : String(cause));
  // Nothing here waits for the computer before it shows: the choice stands at once and comes back only if refused.
  const effort = useChoice(String(thread?.reasoning?.value ?? reasoning?.value ?? ""), (next) => loom.setReasoning(reasoning?.kind ?? "", next), fail);
  const attempt = (action: () => Promise<unknown>) => {
    if (!online) return;
    onError("");
    void action().catch(fail);
  };
  const chooseMode = async (next: string) => {
    if (!online || next === mode) return;
    onError("");
    if (next === "full-access" && !(await confirmBiometric("切换到完全访问"))) return;
    modeChoice.choose(next);
  };
  const profiles = (loom.models?.profiles ?? []).filter((profile) => profile.configured !== false && profile.accessState !== "denied" && profile.available !== false && !profile.setupOnly && `${profile.name} ${profile.model} ${profile.groupName || profile.adapter}`.toLowerCase().includes(query.toLowerCase()));
  return (
    <Sheet open={open} label="这个对话的权限与模型" title="权限与模型" onClose={onClose}>
      <h2 className="m-sheet-title">权限</h2>
      <div className="m-rows" role="radiogroup" aria-label="权限模式">
        {modes.map((value) => (
          <button type="button" className="m-choice" role="radio" aria-checked={value === mode} disabled={!online} key={value} onClick={() => void chooseMode(value)}>
            <span><strong>{MODE_COPY[value]?.name ?? value}</strong><small>{MODE_COPY[value]?.hint ?? ""}</small></span>
            {value === mode ? <Check size={18} strokeWidth={2} /> : value === "full-access" ? <em>需指纹</em> : null}
          </button>
        ))}
      </div>
      {reasoning?.options?.length ? (
        <>
          <h2 className="m-sheet-title">推理强度</h2>
          <div
            className="m-segments m-reasoning-options"
            role="radiogroup"
            aria-label="推理强度"
            style={{ "--m-count": reasoning.options.length, "--m-index": Math.max(0, reasoning.options.findIndex((option) => option.value === effort.value)) } as CSSProperties}
          >
            {reasoning.options.map((option) => (
              <button type="button" role="radio" disabled={!online} aria-checked={option.value === effort.value} key={option.value} onClick={() => { if (option.value !== effort.value) { onError(""); effort.choose(option.value); } }}>
                {option.label ?? option.value}
              </button>
            ))}
          </div>
        </>
      ) : null}
      <h2 className="m-sheet-title">模型</h2>
      <div className="m-toolbar-row">
        <SearchField value={query} onChange={setQuery} label="搜索模型" placeholder="模型名或服务商" />
        <button type="button" className="m-round-tool" aria-label="刷新可用模型" disabled={!online || loom.modelBusy} onClick={() => attempt(() => loom.refreshModels(true))}><RotateCw size={18} strokeWidth={1.75} spinning={loom.modelBusy} /></button>
      </div>
      <div className="m-rows" role="radiogroup" aria-label="模型">
        {profiles.map((profile) => (
          <button type="button" className="m-choice" role="radio" aria-checked={profile.selection === current?.selection} disabled={!online} key={profile.selection} onClick={() => { if (profile.selection !== current?.selection) attempt(() => loom.switchModelProfile(profile.selection)); }}>
            <span><strong>{profile.name || profile.model}</strong><small>{profile.groupName || profile.adapter} · {profile.model}</small></span>
            {profile.selection === current?.selection ? <Check size={18} strokeWidth={2} /> : null}
          </button>
        ))}
      </div>
      {!profiles.length ? <p className="m-note">{query ? "没有匹配的模型" : "暂无可用模型，请在电脑端完成模型配置后刷新。"}</p> : null}
      <Fold open={Boolean(error)}><p className="m-alert" role="alert"><CircleAlert size={16} strokeWidth={1.75} />{error}</p></Fold>
    </Sheet>
  );
}

function ActionRow({ icon, title, detail, tone, disabled, onClick }: { icon: ReactNode; title: string; detail?: string; tone?: "danger" | "accent"; disabled?: boolean; onClick(): void }) {
  return (
    <button type="button" className={`m-row${tone ? ` is-${tone}` : ""}`} disabled={disabled} onClick={onClick}>
      <span className={`m-row-icon${tone === "danger" ? " is-danger" : ""}`} aria-hidden="true">{icon}</span>
      <span className="m-row-text"><strong>{title}</strong>{detail ? <small>{detail}</small> : null}</span>
    </button>
  );
}

function ThreadActions({ open, loom, online, running, space, modeLocked, onMode, onClose, onLeave }: { open: boolean; loom: Loom; online: boolean; running: boolean; space: Space; modeLocked: boolean; onMode(mode: Space): void; onClose(): void; onLeave(): void }) {
  const thread = loom.active?.thread;
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(false);
  useEffect(() => { if (open) { setTitle(thread?.title || ""); setError(""); setDeleting(false); } }, [open, thread?.id]);
  const act = async (action: () => Promise<unknown>) => {
    if (busy || !online) return;
    setBusy(true); setError("");
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const usage = loom.context ? `约 ${loom.context.usedTokens.toLocaleString()} token${loom.context.usedPercent != null ? ` · 已用 ${Math.round(loom.context.usedPercent)}%` : ""}` : "尚未读取，点按刷新";
  const modes: ReadonlyArray<[Space, string]> = [["chat", "对话"], ["build", "建造"]];
  return <Sheet open={open} label="对话详情与操作" title="对话详情" onClose={onClose}>
    <p className="m-path">{thread?.workspace || "发送第一条消息后创建对话"}</p>
    <h2 className="m-sheet-title">模式</h2>
    <div className="m-segments is-capsule" role="radiogroup" aria-label="对话与建造模式" style={{ "--m-count": 2, "--m-index": space === "build" ? 1 : 0 } as CSSProperties}>
      <NavCapsule index={space === "build" ? 1 : 0} variant="segment" />
      {modes.map(([value, name]) => (
        <button type="button" role="radio" key={value} aria-checked={space === value} disabled={modeLocked || (value === "build" && thread?.archived)} onClick={() => onMode(value)}>{name}模式</button>
      ))}
    </div>
    {thread ? <>
      <h2 className="m-sheet-title">标题</h2>
      <div className="m-inline-field">
        <label className="m-field"><input aria-label="对话标题" value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)} disabled={busy} /></label>
        <button type="button" className="m-button is-tint" aria-label="保存标题" disabled={!online || busy || !title.trim() || title.trim() === thread.title} onClick={() => void act(() => loom.renameThread(thread.id, title.trim()))}>保存</button>
      </div>
      <h2 className="m-sheet-title">运行与上下文</h2>
      <div className="m-rows">
        {running ? <ActionRow icon={thread.paused ? <Play {...ICON} /> : <Pause {...ICON} />} title={thread.paused ? "继续对话运行" : "在安全点暂停"} disabled={!online || busy} onClick={() => void act(() => loom.setPaused(!thread.paused))} /> : null}
        <ActionRow icon={<RotateCw {...ICON} />} title="刷新对话状态" disabled={!online || busy} onClick={() => void act(() => loom.refreshActiveThreadState())} />
        <ActionRow icon={<Activity {...ICON} />} title="上下文用量" detail={usage} disabled={!online || busy} onClick={() => void act(() => loom.refreshContext(thread.id))} />
        <ActionRow icon={<Layers {...ICON} />} title={loom.compacting ? "正在整理上下文…" : "整理上下文"} detail="调用模型生成摘要，保留近期内容" disabled={!online || busy || running || loom.compacting} onClick={() => void act(() => loom.compactContext())} />
      </div>
      <h2 className="m-sheet-title">对话管理</h2>
      <div className="m-rows">
        <Memories threadId={thread.id} online={online} />
        <ActionRow icon={<GitFork {...ICON} />} title="从这里分支新对话" disabled={!online || busy || running} onClick={() => void act(async () => { await loom.forkThread(thread.id); onClose(); })} />
        <ActionRow icon={thread.archived ? <ArchiveRestore {...ICON} /> : <Archive {...ICON} />} title={thread.archived ? "恢复到对话列表" : "归档对话"} tone={thread.archived ? undefined : "danger"} disabled={!online || busy || running} onClick={() => void act(async () => { await loom.archiveThread(thread.id, !thread.archived, () => undefined); onClose(); onLeave(); })} />
        <ActionRow icon={<Trash2 {...ICON} />} title={deleting ? "再点一次，永久删除" : "删除对话"} detail={deleting ? "对话记录删除后无法恢复，电脑上的项目文件不受影响" : undefined} tone="danger" disabled={!online || busy || running} onClick={() => {
          if (!deleting) { setDeleting(true); return; }
          void act(async () => { if (!(await confirmBiometric("删除对话"))) return; await loom.deleteThread(thread.id); onClose(); onLeave(); });
        }} />
      </div>
    </> : <p className="m-note">模型和权限可从输入框旁调整。</p>}
    <Fold open={Boolean(error)}><p className="m-alert" role="alert">{error}</p></Fold>
  </Sheet>;
}

function ProjectChooser({ open, loom, online, chosen, onChoose, onClose }: { open: boolean; loom: Loom; online: boolean; chosen: Place | null; onChoose(workspace?: string, projectId?: string): void; onClose(): void }) {
  useEffect(() => { if (open && online) void loom.refreshProjects(); }, [open, online, loom.refreshProjects]);
  return (
    <Sheet open={open} label="选择项目" title="在哪个项目里开始？" close="取消" onClose={onClose}>
      <div className="m-group-head">
        <h2 className="m-sheet-title">电脑上的项目</h2>
        <ProjectRefresh library={loom} online={online} />
      </div>
      <ProjectReadStatus library={loom} online={online} />
      {!loom.projects.length && !loom.projectsLoading && !loom.projectsError ? <p className="m-note">还没有项目。可在「项目」页添加电脑上的工作目录。</p> : null}
      <div className="m-rows">
        {loom.projects.map((project) => (
          <button type="button" className="m-choice" key={project.id} disabled={!online} onClick={() => onChoose(project.root, project.id)}>
            <span className="m-tile is-accent" aria-hidden="true"><FolderOpen size={19} strokeWidth={1.75} /></span>
            <span><strong>{project.name}</strong><small className="m-path">{project.root}</small></span>
            {chosen?.projectId === project.id ? <Check size={18} strokeWidth={2} aria-label="当前" /> : chosen ? null : <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />}
          </button>
        ))}
        <button type="button" className="m-choice" disabled={!online} onClick={() => onChoose()}>
          <span className="m-tile" aria-hidden="true"><Monitor size={19} strokeWidth={1.75} /></span>
          <span><strong>不选项目</strong><small>使用电脑上的默认位置</small></span>
          {chosen && !chosen.projectId ? <Check size={18} strokeWidth={2} aria-label="当前" /> : chosen ? null : <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />}
        </button>
      </div>
    </Sheet>
  );
}

/** The approval card lives in the transcript; this brings you back when you have scrolled off it. */
function useApprovalOffscreen(active: boolean): boolean {
  const [offscreen, setOffscreen] = useState(false);
  useEffect(() => {
    setOffscreen(false);
    if (!active) return;
    let observer: IntersectionObserver | null = null;
    const attach = window.setInterval(() => {
      const card = document.querySelector(".m-stage .approval-card");
      if (!card) return;
      window.clearInterval(attach);
      observer = new IntersectionObserver(([entry]) => setOffscreen(!entry.isIntersecting));
      observer.observe(card);
    }, 200);
    return () => { window.clearInterval(attach); observer?.disconnect(); };
  }, [active]);
  return offscreen;
}

/** A wait shorter than this is not worth a spinner: sending used to flash one every time. */
const SENDING_NOTICE_MS = 400;
/** How long a conversation may be drawn in slices before it is simply drawn. */
const SLICED_MS = 260;

function ThreadView({ loom, shown, space, online, connecting, waiting, draftKey, drafts, place, onPlace, swapped, navigationError, agentView, onBack, onMode, onOpenAgent }: { loom: Loom; shown: boolean; space: Space; online: boolean; connecting: boolean; waiting: boolean; draftKey: string; drafts: Drafts; place: Place; onPlace(): void; swapped: boolean; navigationError: string; agentView: boolean; onBack(): void; onMode(mode: Space): void; onOpenAgent(id: string): void }) {
  const thread = loom.active?.thread;
  const handoffNavigation = { current: loom.openThread };
  const handoffError = useHandoffNavigation(loom.openingThreadId || thread?.id, handoffNavigation);
  // The screen arrives at once; until the Host answers it must not show the previous conversation.
  const opening = waiting || Boolean(loom.openingThreadId && thread?.id !== loom.openingThreadId);
  // The screen itself comes first. A conversation is a few frames' work to lay out, and done in the tap that opened it
  // that work stood in front of the slide: the finger was up for half a second before anything moved. It is drawn in
  // slices, so the page still answers meanwhile; an answer being written can keep pushing slices back, so not for long.
  const [arrived, setArrived] = useState(false);
  useEffect(() => {
    let live = true, timer = 0;
    void afterNextPaint().then(() => {
      if (!live) return;
      startTransition(() => setArrived(true));
      timer = window.setTimeout(() => setArrived(true), SLICED_MS);
    });
    return () => { live = false; window.clearTimeout(timer); };
  }, []);
  const offlineNotice = useHeld(!online, OFFLINE_NOTICE_MS);
  const running = Boolean(loom.turnActive || (thread && threadBusy(thread)));
  // A new conversation's draft is kept under its space until its first message gives it an id.
  const isNew = !thread && !opening;
  const key = draftKey.startsWith("new:") && thread && !opening ? thread.id : draftKey;
  const [text, setText] = useState(() => drafts.text(draftKey));
  const written = useRef(key);
  useLayoutEffect(() => {
    if (written.current !== key) { drafts.write(written.current, ""); drafts.settle(written.current, key); written.current = key; }
    drafts.write(key, text);
  }, [drafts, key, text]);
  const [pane, setPane] = useState<"chat" | "build">("chat");
  const [branch, setBranch] = useState<BuildBranch | null>(null);
  const [buildDock, setBuildDock] = useState<HTMLDivElement | null>(null);
  const chooseBranch = (next: BuildBranch | null) => { setBranch(next); setPane(next ? "build" : "chat"); };
  const [weaveBudget, setWeaveBudget] = useState(1000000);
  const [buildBusy, setBuildBusy] = useState(false);
  const [details, setDetails] = useState(false);
  const [queue] = useState(() => drafts.queue(draftKey));
  const attachments = useSyncExternalStore(queue.subscribe, queue.snapshot);
  const [picking, setPicking] = useState(false);
  const [sending, setSending] = useState(false);
  const sendLock = useRef(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const attachmentsReady = attachments.every((item) => item.status === "ready");
  const [controls, setControls] = useState(false);
  const [error, setError] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  // A new task is there to be written: the field takes the cursor once the screen has arrived.
  useEffect(() => {
    if (!isNew || !online) return;
    const timer = window.setTimeout(() => { if (!document.querySelector(".m-sheet-host[data-open]")) field.current?.focus({ preventScroll: true }); }, RETAIN.flow);
    return () => window.clearTimeout(timer);
    // Only for the screen as it opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // An answered approval leaves at once and folds away, as on the desktop (App.tsx): the Host only marks it
  // approved, and left in the list it kept its buttons and split the exec row from the process it started.
  const [dismissedApprovals, setDismissedApprovals] = useState<ReadonlySet<string>>(() => new Set());
  const reduceMotion = useReducedMotion();
  const keptItems = useLeavingItems(
    loom.items,
    (item) => !isResolvedApproval(item) && !dismissedApprovals.has(item.id),
    (item) => item.type === "approval",
    reduceMotion ? 0 : RETAIN.fold,
    [dismissedApprovals],
  );
  // While an answered card folds away it waits at the end of its turn. Left in place it split the exec row
  // from the process it started for the length of the fold, so the steps above flashed into a summary line
  // and the command showed twice.
  const transcriptItems = useMemo(() => {
    if (!keptItems.some((item) => item.leaving)) return keptItems;
    const leaving = keptItems.filter((item) => item.leaving);
    const rest = keptItems.filter((item) => !item.leaving);
    for (const card of leaving) {
      let at = -1;
      rest.forEach((item, index) => { if (item.turnId === card.turnId) at = index; });
      rest.splice(at + 1, 0, card);
    }
    return rest;
  }, [keptItems]);
  const waitingApproval = transcriptItems.some((item) => item.type === "approval" && !item.leaving && !isResolvedApproval(item));
  const approvalOffscreen = useApprovalOffscreen(waitingApproval);
  const approvalJump = useMotionPresence(approvalOffscreen, RETAIN.fast);
  const fieldHeight = useRef(0);
  const sendingShown = useHeld(sending, SENDING_NOTICE_MS);
  const glyphKind = sendingShown ? "sending" : running && !text.trim() && !attachments.length ? "stop" : "send";
  const fail = (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause));
  const [choiceError, setChoiceError] = useState("");
  const modeChoice = useChoice(thread?.permissionMode || loom.draftPermissionMode || "approval", loom.setPermissionMode, (cause) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    setChoiceError(message); setError(message);
  });

  const handleApproval = useCallback(async (item: TranscriptItem, decision: ApprovalDecision, feedback?: string) => {
    setError("");
    try {
      if (decision === "acceptWithPrefixRule" && !(await confirmBiometric("这个项目以后都允许这类命令"))) return;
      setDismissedApprovals((current) => new Set(current).add(item.id));
      await loom.respondApproval(item, decision, feedback);
    } catch (cause) {
      setDismissedApprovals((current) => { const next = new Set(current); next.delete(item.id); return next; });
      fail(cause);
    }
  }, [loom.respondApproval]);

  // A choice card's answer is a message like any other: the same mode and budget the composer would send with.
  const handlePrompt = useCallback(async (prompt: string) => {
    await loom.send(prompt, [], undefined, { weave: space === "build", ...(space === "build" ? { weaveBudget } : {}) });
  }, [loom.send, space, weaveBudget]);
  const promptDisabled = !online || running || buildBusy || Boolean(thread?.archived);

  const submit = async () => {
    const body = text.trim();
    if (sendLock.current || buildBusy || !online || picking || !attachmentsReady || thread?.archived || (!body && !attachments.length)) return;
    const sent = attachments.map((item) => ({ path: item.path!, name: item.file.name }));
    sendLock.current = true;
    setSending(true); setError("");
    // The message leaves from where it is drawn: the transcript flies it up once it has its entry (sendFlight.ts).
    try {
      // A permission chosen a moment ago is on the computer before the words that should run under it.
      if (modeChoice.pending) await modeChoice.settled();
      if (alive.current) recordSendOrigin(field.current);
      const request = loom.send(body, sent, undefined, { weave: space === "build", ...(space === "build" ? { weaveBudget } : {}) });
      setText("");
      await request;
      queue.clear();
    } catch (cause) {
      // The field stayed open meanwhile: what could not be sent goes back in front of what was written since. Left
      // meanwhile, the words go back to the draft, not away.
      if (alive.current) { setText((current) => (current.trim() && current !== text ? `${body}\n${current}` : body)); fail(cause); } else drafts.write(written.current, body);
    } finally { sendLock.current = false; if (alive.current) setSending(false); }
  };

  const attach = async () => {
    if (picking || sending || buildBusy || !online) return;
    setPicking(true);
    setError("");
    try {
      const files = await pickMobileFiles();
      if (alive.current) setError(queue.add(files).join("\n"));
    } catch (cause) { if (alive.current) fail(cause); }
    finally { if (alive.current) setPicking(false); }
  };

  // Measured at auto height with the transition off, then played from the old height to the new one.
  useLayoutEffect(() => {
    const area = field.current;
    if (!area) return;
    area.style.transition = "none";
    area.style.height = "auto";
    const next = Math.min(area.scrollHeight, 132);
    // Most characters change nothing about the box: then there is nothing to lay out twice.
    if (next === fieldHeight.current) { area.style.height = `${next}px`; area.style.transition = ""; return; }
    area.style.height = `${fieldHeight.current || next}px`;
    void area.offsetHeight;
    area.style.transition = "";
    area.style.height = `${next}px`;
    fieldHeight.current = next;
  }, [text]);

  const mode = modeChoice.value;
  const blank = !loom.items.length && !opening;
  const isAgent = Boolean(thread?.agentRole || agentView);
  const outcome = thread && !running ? threadOutcome(thread) : null;
  const placeName = place.projectId ? loom.projects.find((project) => project.id === place.projectId)?.name || placeOf(place.workspace) : "电脑的默认位置";
  const companion = useCompanionShown();
  const placeChip = isNew ? (
    <button type="button" className="m-place" disabled={sending} aria-label={`在${placeName}开始，点按更换`} onClick={onPlace}>
      <span><FolderOpen size={15} strokeWidth={1.75} /><b>{placeName}</b><ChevronDown size={12} strokeWidth={2} /></span>
    </button>
  ) : null;
  const heading = isAgent && thread ? `${agentRoleName(thread.agentRole || "worker")} · ${thread.id.slice(0, 8)}` : thread?.title || (space === "build" ? "新建造" : "新任务");
  return (
    // Answering in the dock and sending keep the keyboard where it is: letting the field go moved the page between the
    // finger going down and coming up, the first tap on an approval was lost, and every message sent dropped the keyboard.
    // A keyboard that was put away stays away: there the field gives up its cursor, or the tap would bring it back.
    <div className={`m-thread${swapped ? " is-swapped" : ""}`} data-companion={companion ? "" : undefined} onMouseDown={(event) => { if (document.documentElement.dataset.keyboard && (event.target as Element).closest(".m-build-dock button, .m-round")) event.preventDefault(); }}>
      <Fold open={offlineNotice}><p className="m-banner" role="status"><Roll text={connecting ? "正在重新连接…" : "电脑离线，暂时不能操作"} /></p></Fold>
      <header className="m-thread-head">
        <button type="button" className="m-icon-button" aria-label={isAgent ? "返回父对话" : "返回"} onClick={onBack}><ChevronLeft size={24} strokeWidth={1.75} /></button>
        <div>
          <h1><Swap id={opening ? "opening" : heading}>{opening ? "正在打开…" : heading}</Swap></h1>
          <p><span className={`m-dot is-${!online ? "idle" : running ? "run" : outcome?.bad ? "bad" : "on"}`} aria-hidden="true" /><MotionValue value={!online ? "off" : running ? "run" : outcome?.bad ? "bad" : space}>{!online ? "电脑离线" : running ? "正在运行" : outcome?.bad ? outcome.text : space === "build" ? "建造" : "对话"}</MotionValue>{thread?.workspace ? ` · ${placeOf(thread.workspace)}` : isNew && place.workspace ? ` · ${placeOf(place.workspace)}` : ""}</p>
        </div>
        <button type="button" className="m-icon-button" aria-label="对话详情与操作" disabled={opening || sending || buildBusy} onClick={() => setDetails(true)}><Ellipsis size={22} /></button>
      </header>
      <AnimatedFold open={Boolean(navigationError)}><p className="m-alert m-page-alert" role="alert">{navigationError}</p></AnimatedFold>
      <ThreadHandoffPanel threadId={thread?.id} navigation={handoffNavigation} navigationError={handoffError} />
      {space === "build" && !opening && arrived ? <div className="m-stage m-build-stage" hidden={pane !== "build"}><Room><MobileBuildPanel lead={placeChip} model={loom.models?.current} onModelSettings={() => setControls(true)} items={loom.items} dock={buildDock} branch={branch} onBranch={chooseBranch} key={thread?.id || "draft"} threadId={thread?.id} workspace={thread?.workspace || place.workspace} online={online} chatting={running} visible={true} attachments={attachments.filter((item) => item.status === "ready").map((item) => ({ path: item.path!, name: item.file.name }))} attachmentsReady={attachmentsReady && !picking && !sending} onConsumeAttachments={() => queue.clear()} onBudget={setWeaveBudget} onBusy={setBuildBusy} onOpenAgent={onOpenAgent} /></Room></div> : null}
      {opening ? (
        <div className="m-stage is-opening" key="opening"><Skeleton rows={4} /></div>
      ) : !blank && !arrived ? (
        // Its own element, like the skeleton: the conversation that follows is then new, and fades in where it lands
        // part way through the slide. In a reused element the fade had already run, unseen, and the words just appeared.
        <div className="m-stage" key="coming" />
      ) : blank ? (
        <div className="m-stage is-blank" hidden={space === "build" && pane === "build"}>
          <Empty icon={space === "build" ? <Blocks size={24} strokeWidth={1.5} /> : <MessagesSquare size={24} strokeWidth={1.5} />} title={space === "build" ? "想让电脑建造什么？" : "想让电脑做什么？"} hint={space === "build" ? "先说目标。电脑给出方案，你确认后才开工。" : "工作在电脑上进行，你可以随时回来看。"} />
        </div>
      ) : (
        <div ref={conversationGives} className="conversation-stage m-stage" data-more-above={online && loom.hasOlderTurns ? "" : undefined} hidden={space === "build" && pane === "build"}>
          <Transcript
            threadId={thread?.id}
            runtimePhase={loom.modelActivity?.turnId === thread?.currentTurnId ? loom.modelActivity?.phase : undefined}
            items={transcriptItems}
            running={running}
            currentTurnId={running ? thread?.currentTurnId : undefined}
            workspace={thread?.workspace}
            onApproval={handleApproval}
            onPrompt={handlePrompt}
            promptDisabled={promptDisabled}
            usageReady={false}
          />
          <TranscriptScrollController
            items={transcriptItems}
            threadId={thread?.id}
            currentTurnId={thread?.currentTurnId}
            running={running}
            hasOlder={loom.hasOlderTurns}
            loadingOlder={loom.loadingOlderTurns}
            onLoadOlder={loom.loadOlderTurns}
          />
          {approvalJump.mounted ? (
            <button type="button" className="m-approval-jump" data-phase={approvalJump.phase} onClick={() => document.querySelector(".m-stage .approval-card")?.scrollIntoView({ block: "center" })}>
              <ArrowDown size={16} strokeWidth={2} />等你批准
            </button>
          ) : null}
        </div>
      )}
      {space === "build" ? <div ref={setBuildDock} className="m-build-dock" /> : null}
      <footer className="m-composer">
        {space === "chat" ? placeChip : null}
        <PhoneCompanion holds={shown} dock={buildDock} />
        {thread?.archived ? <p className="m-alert">此对话已归档，可在详情中恢复后继续。</p> : null}
        <Fold open={Boolean(error)}><p className="m-alert" role="alert"><CircleAlert size={16} strokeWidth={1.75} />{error}</p></Fold>
        <AttachmentTray items={attachments} queue={queue} online={online} disabled={sending || buildBusy} />
        <div className="m-composer-box">
          <textarea className="m-composer-input" ref={field} rows={1} disabled={buildBusy || thread?.archived} aria-label={running ? "插话" : "发消息"} placeholder={running ? "插话，下个安全点生效" : space === "build" ? "描述建造目标，或向电脑提问" : "发消息"} value={text} onChange={(event) => setText(event.target.value)} onPaste={(event) => {
            const files = Array.from(event.clipboardData.files);
            if (files.length && online && !sending && !buildBusy) { event.preventDefault(); setError(queue.add(files).join("\n")); }
          }} />
          <div className="m-composer-tools">
            <button type="button" className="m-tool" aria-label={picking ? "正在选择附件" : "添加附件"} title="添加文件或图片 · 单个最大 10 MB，最多 10 个" disabled={!online || picking || sending || buildBusy || thread?.archived || attachments.length >= MAX_ATTACHMENTS} onClick={() => void attach()}><Plus {...ICON} /></button>
            <button type="button" className="m-chip" data-press="none" disabled={sending || buildBusy || opening} onClick={() => setControls(true)}>
              <span>
                <b key={`${mode}:${loom.models?.current?.selection ?? ""}`}>
                  <span className="m-chip-mode">{MODE_COPY[mode]?.name ?? mode}</span>{" "}
                  <span className="m-chip-model">{loom.models?.current?.name || loom.models?.current?.model || "模型"}</span>
                </b>
                <ChevronDown size={12} strokeWidth={2} />
              </span>
            </button>
            {/* Send and stop are one disc: its colour turns, and only the glyph inside is replaced. */}
            <button
              type="button"
              className={`m-round is-${glyphKind === "stop" ? "stop" : "send"}`}
              aria-label={glyphKind === "stop" ? "停止运行" : glyphKind === "sending" ? "正在发送" : "发送"}
              disabled={glyphKind === "stop" ? !online : !online || sending || picking || buildBusy || thread?.archived || !attachmentsReady || (!text.trim() && !attachments.length)}
              onClick={() => { if (glyphKind === "stop") void loom.interrupt().catch(fail); else void submit(); }}
            >
              <span className="m-round-glyph" key={glyphKind}>
                {glyphKind === "stop" ? <Square size={14} strokeWidth={2} fill="currentColor" /> : glyphKind === "sending" ? <i className="m-attachment-spinner" /> : <Send size={18} strokeWidth={2} />}
              </span>
            </button>
          </div>
        </div>
      </footer>
      <Controls open={controls} loom={loom} online={online} mode={modeChoice} error={choiceError} onError={setChoiceError} onClose={() => setControls(false)} />
      <ThreadActions open={details} loom={loom} online={online} running={running} space={space} modeLocked={sending || buildBusy || opening} onMode={(next) => { setDetails(false); onMode(next); chooseBranch(null); }} onClose={() => setDetails(false)} onLeave={onBack} />
    </div>
  );
}

function ConnectionLog({ open, onClose }: { open: boolean; onClose(): void }) {
  const events = useMemo(() => (open ? readConnectionLog() : []), [open]);
  return (
    <Sheet open={open} label="连接记录" close="关闭" onClose={onClose}>
      <p className="m-note">最近的连接变化，最新的在最上面。</p>
      {events.length ? (
        <div className="m-rows">
          {events.map((entry) => (
            <div className="m-row is-static" key={`${entry.at}:${entry.event}`}>
              <span className={`m-dot is-${entry.event === "connected" || entry.event === "computer-online" ? "on" : "idle"}`} aria-hidden="true" />
              <span className="m-row-text"><strong>{connectionEventText(entry)}</strong></span>
              <small>{clockTime(entry.at)}</small>
            </div>
          ))}
        </div>
      ) : <p className="m-note">还没有记录。</p>}
    </Sheet>
  );
}

const More = memo(function More({ shell, active }: { shell: ShellState; active: boolean }) {
  const companion = useCompanionShown();
  const [confirming, setConfirming] = useState(false);
  const [devices, setDevices] = useState<AccountDevices | null>(null);
  const [log, setLog] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!active) return;
    let live = true;
    fetchAccountDevices()
      .then((next) => { if (live) setDevices(next); })
      .catch((cause) => { if (live) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { live = false; };
  }, [shell.socket, active]);

  // The relay knows who is online right now; the account remembers everyone else.
  const liveIds = new Set(shell.devices.map((device) => device.id));
  const known = devices?.computers ?? [];
  const computers = [
    ...shell.devices.map((device) => ({ id: device.id ?? "", name: device.name ?? "", platform: device.platform ?? "", version: device.version ?? "", online: true, seen: 0 })),
    ...known.filter((computer) => !liveIds.has(computer.id)).map((computer) => ({ id: computer.id, name: computer.name, platform: computer.platform, version: computer.version ?? "", online: false, seen: computer.last_seen_at })),
  ];
  const currentComputer = computers.find((device) => device.id === shell.deviceId) ?? computers[0];
  const desktopVersion = (currentComputer?.version || shell.devices.find((device) => device.id === shell.deviceId)?.version || "").trim();

  return (
    <>
      <Group title="电脑">
        {computers.length ? computers.map((device) => (
          <button type="button" className="m-row" key={device.id} disabled={device.id === shell.deviceId || !device.online} onClick={() => selectDevice(device.id)}>
            <span className={`m-tile${device.id === shell.deviceId ? " is-accent" : device.online ? "" : " is-dim"}`} aria-hidden="true">{deviceIcon(device)}</span>
            <span className="m-row-text"><strong><Roll text={device.name || "Loom 电脑"} /></strong><small><Roll text={device.id === shell.deviceId ? "正在使用" : device.online ? "在线 · 点按切换" : `离线 · 最近在线 ${ago(device.seen)}`} /></small></span>
            {device.id === shell.deviceId ? <Check size={18} strokeWidth={2} /> : device.online ? <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} /> : null}
          </button>
        )) : <p className="m-rows-note">没有在线的电脑。</p>}
        <div className="m-row is-static">
          <span className="m-tile" aria-hidden="true"><Monitor {...ICON} /></span>
          <span className="m-row-text"><strong>电脑版 Loom</strong><small>{desktopVersion ? `v${desktopVersion.replace(/^v/, "")}` : "未连接"}</small></span>
        </div>
      </Group>
      {devices?.phones.length ? (
        <Group title="受信任的手机">
          {devices.phones.map((phone) => (
            <div className="m-row is-static" key={phone.id}>
              <span className={`m-dot is-${phone.current || phone.online ? "on" : "idle"}`} aria-hidden="true" />
              <span className="m-row-text"><strong><Roll text={phone.name || "手机"} /></strong><small><Roll text={phone.online || phone.current ? "在线" : `最近使用 ${ago(phone.last_used_at)}`} /></small>{phoneLine(phone.info, phone.name) ? <small>{phoneLine(phone.info, phone.name)}</small> : null}</span>
              {phone.current ? <span className="m-badge is-run">这部手机</span> : null}
            </div>
          ))}
        </Group>
      ) : null}
      {devices?.history.length ? (
        <Group title="历史设备">
          {devices.history.map((phone) => (
            <div className="m-row is-static" key={phone.id}>
              <span className="m-row-text"><strong>{phone.name || "手机"}</strong></span>
              <small>{ago(phone.removed_at)}移除</small>
            </div>
          ))}
        </Group>
      ) : null}
      <Fold open={Boolean(error)}><p className="m-alert" role="alert"><CircleAlert size={16} strokeWidth={1.75} />{error}</p></Fold>
      <Group title="权限">
        <ApprovalRules online={shell.online} />
        <Extensions online={shell.online} />
      </Group>
      <Group title="帮助">
        <button type="button" className="m-row" onClick={() => setLog(true)}>
          <span className="m-row-icon" aria-hidden="true"><History {...ICON} /></span>
          <span className="m-row-text"><strong>连接记录</strong><small>查看掉线原因</small></span>
          <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
        </button>
        <button type="button" className="m-row" onClick={() => void window.loom.openExternal(WEB_URL)}>
          <span className="m-row-icon" aria-hidden="true"><ExternalLink {...ICON} /></span>
          <span className="m-row-text"><strong>在网页打开完整版</strong><small>loom.smirel.com</small></span>
          <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
        </button>
      </Group>
      <Group title="这部手机">
        <PhoneRows active={active} />
        <button type="button" role="switch" aria-checked={companion} className="m-row" onClick={() => showCompanion(!companion)}>
          <span className="m-row-icon" aria-hidden="true"><Sparkles {...ICON} /></span>
          <span className="m-row-text"><strong>风车挂件</strong><small>站在输入框和导航栏上，点一下会展开</small></span>
          <i className="m-switch" aria-hidden="true" />
        </button>
        <AnimatedFold open={confirming} appear={false}>
          <div className="m-confirm">
            <p>解除后这部手机不能再控制电脑，需要重新扫码配对。</p>
            <div>
              <button type="button" className="m-button" onClick={() => setConfirming(false)}>取消</button>
              <button type="button" className="m-button is-danger" onClick={unpair}>解除配对</button>
            </div>
          </div>
        </AnimatedFold>
        <AnimatedFold open={!confirming} appear={false}>
          <button type="button" className="m-row is-danger" onClick={() => setConfirming(true)}><span className="m-row-icon is-danger" aria-hidden="true"><LogOut {...ICON} /></span><span className="m-row-text"><strong>解除配对</strong></span></button>
        </AnimatedFold>
      </Group>
      <p className="m-note">移除其他手机、修改模型密钥和账号，都要在电脑上操作。</p>
      <ConnectionLog open={log} onClose={() => setLog(false)} />
    </>
  );
});

/** The conversations of one tab: its own search box, and its own place when you come back to it. */
const ThreadList = memo(function ThreadList({ library, kind, online, threads, drafted, onOpen, onError }: { library: Library; kind: Space; online: boolean; threads: ThreadRecord[]; drafted: ReadonlySet<string>; onOpen: OpenThread; onError(message: string): void }) {
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const list = searchThreads(threads, query);
  const archived = library.threadView === "archived";
  return (
    <>
      <div className="m-toolbar">
        <div className="m-toolbar-row">
          <SearchField value={query} onChange={setQuery} label={`搜索${kind === "build" ? "建造" : "对话"}`} placeholder="搜索标题或工作目录" />
          <button type="button" className="m-round-tool" aria-label="刷新列表" disabled={!online || refreshing} onClick={() => { setRefreshing(true); void library.refreshThreads().catch((cause) => onError(String(cause))).finally(() => setRefreshing(false)); }}><RotateCw size={18} strokeWidth={1.75} spinning={refreshing} /></button>
        </div>
        <div className="m-segments is-compact is-capsule" role="radiogroup" aria-label="列表范围" style={{ "--m-count": 2, "--m-index": archived ? 1 : 0 } as CSSProperties}>
          <NavCapsule index={archived ? 1 : 0} variant="segment" />
          {(["active", "archived"] as const).map((view) => (
            <button type="button" role="radio" key={view} aria-checked={archived === (view === "archived")} disabled={!online} onClick={() => { if (archived !== (view === "archived")) void library.setThreadView(view).catch((cause) => onError(String(cause))); }}>{view === "archived" ? "已归档" : "进行中"}</button>
          ))}
        </div>
      </div>
      <AnimatedFold open={Boolean(list.length)} fade={false} appear={false}>
        <Group><MotionRows items={list} itemKey={(thread) => thread.id}>{(thread) => <ThreadRow thread={thread} draft={drafted.has(thread.id)} onOpen={onOpen} />}</MotionRows></Group>
      </AnimatedFold>
      <AnimatedFold open={!list.length} appear={false}>
        <Empty icon={kind === "build" ? <Blocks size={24} strokeWidth={1.5} /> : <MessagesSquare size={24} strokeWidth={1.5} />} title={query ? "没有匹配的对话" : archived ? "没有已归档的对话" : kind === "build" ? "还没有建造" : "还没有对话"} />
      </AnimatedFold>
    </>
  );
});

function waitingShown(threads: ThreadRecord[]): number {
  return threads.filter((thread) => !thread.parentThreadId && thread.status === "waiting_approval").length;
}

function Session({ shell, onRestart }: { shell: ShellState; onRestart(): void }) {
  const loom = useLoom();
  const [tab, setTab] = useState<Tab>("now");
  const [open, setOpen] = useState<Space | null>(null);
  const [viewKey, setViewKey] = useState(0);
  const [viewSwapped, setViewSwapped] = useState(false);
  const [visited, setVisited] = useState<ReadonlySet<Tab>>(() => new Set<Tab>(["now"]));
  if (!visited.has(tab)) setVisited(new Set(visited).add(tab));
  // Asked for before the computer's list was in: launch opens a conversation of its own then, and it must not win.
  const [asked, setAsked] = useState<{ run(): void } | null>(null);
  const ready = loom.connection === "ready";
  useEffect(() => { if (ready && asked) { setAsked(null); asked.run(); } }, [asked, ready]);
  const pages = useRef(new Map<Tab, HTMLElement>());
  const [navigationError, setNavigationError] = useState("");
  const navigationVersion = useRef(0);
  const [relatedOpening, setRelatedOpening] = useState(false);
  const [agentOrigin, setAgentOrigin] = useState<{ agentId: string; parentId: string; parentSpace: Space } | null>(null);
  const [place, setPlace] = useState<Place>({});
  const [draftKey, setDraftKey] = useState("");
  const drafts = useState(() => new Drafts(shell.deviceId, uploadMobileFile))[0];
  useEffect(() => () => drafts.dispose(), [drafts]);
  const [spaces, setSpaces] = useState<Record<string, Space>>(() => {
    try { const stored = JSON.parse(localStorage.getItem(`loom.mobile.spaces:${shell.deviceId}`) || "{}"); return Object.fromEntries(Object.entries(stored).filter(([, mode]) => mode === "chat" || mode === "build")) as Record<string, Space>; } catch { return {}; }
  });
  const [choosing, setChoosing] = useState<Space | null>(null);
  const cached = useMemo(readCachedThreads, []);
  const online = shell.socket === "open" && shell.online;
  const offlineNotice = useHeld(!online, OFFLINE_NOTICE_MS);
  const screen = useMotionPresence(Boolean(open), RETAIN.flow);
  // What had the focus is behind something now, or leaving with its keyboard.
  useLayoutEffect(() => { const held = document.activeElement; if (held instanceof HTMLElement && held.closest(open ? ".m-shell" : ".m-screen")) held.blur(); }, [open]);
  // A page that is not chosen is only unseen (mobile-motion.css): what had the focus on it lets go.
  useLayoutEffect(() => { const held = document.activeElement; if (held instanceof HTMLElement && held.closest('.m-body[aria-hidden="true"]')) held.blur(); }, [tab]);
  // A page nobody can see is not drawn (mobile.css): one that is not chosen, once it has faded, and every one once a
  // conversation has covered them. Painted unseen, they were sorted into layers on every frame of whatever moved, and
  // a rule that paused their loops had hundreds of elements styled again on each tap.
  const covered = Boolean(open);
  useLayoutEffect(() => { if (!covered) pages.current.get(tab)?.removeAttribute("data-away"); }, [covered, tab]);
  useEffect(() => {
    let timer = 0;
    // A page nobody has been to yet is left alone, so that what is read ahead into it is laid out too.
    const frame = requestAnimationFrame(() => {
      timer = window.setTimeout(() => { for (const [key, page] of pages.current) page.toggleAttribute("data-away", (covered || key !== tab) && visited.has(key)); }, covered ? COVERED_AFTER_MS : RETAIN.fast);
    });
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer); };
  }, [covered, tab, visited]);
  const screenElement = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (screen.mounted) playEntrance(screenElement.current); }, [screen.mounted]);
  const badge = useMotionPresence(waitingShown(loom.threads) > 0, RETAIN.fast);
  const badgeCount = useLatchedWhile(waitingShown(loom.threads) > 0, waitingShown(loom.threads));
  const space = useLatchedWhile(Boolean(open), open ?? "chat");
  const chosenSpace = useLatchedWhile(Boolean(choosing), choosing ?? "chat");

  // Until the computer answers, the list is the one from last time: it is nearly always still right, and it can be tapped.
  const known = loom.threads.length || loom.connection !== "connecting" ? loom.threads : cached as ThreadRecord[];
  const threads = useMemo(() => [...known].filter((thread) => !thread.parentThreadId)
    .sort((a, b) => Date.parse(String(b.updatedAt)) - Date.parse(String(a.updatedAt))), [known]);
  const modeOf = (thread: ThreadRecord): Space => spaces[thread.id] || (thread.weave ? "build" : "chat");
  useEffect(() => {
    const id = loom.active?.thread.id;
    if (open && id && !loom.openingThreadId && !relatedOpening) setSpaces((current) => current[id] === open ? current : { ...current, [id]: open });
  }, [open, loom.active?.thread.id, loom.openingThreadId, relatedOpening]);
  useEffect(() => { try { localStorage.setItem(`loom.mobile.spaces:${shell.deviceId}`, JSON.stringify(spaces)); } catch {} }, [spaces, shell.deviceId]);
  useEffect(() => {
    if (!online || loom.connection !== "ready") return;
    const refresh = () => { if (!document.hidden) { void loom.refreshProjects(); void loom.refreshThreads().catch(() => {}); } };
    const timer = window.setInterval(refresh, 30000);
    window.addEventListener("focus", refresh); document.addEventListener("visibilitychange", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [online, loom.connection, loom.refreshProjects, loom.refreshThreads]);

  // The shell keeps the connection for these after the app leaves the screen, so an
  // approval on a turn that began before the app opened still reaches the phone.
  useEffect(() => {
    if (loom.connection !== "ready") return;
    reportBusyThreads(loom.threads.filter(threadBusy).map((thread) => thread.id));
    writeCachedThreads(threads);
  }, [loom.connection, loom.threads, threads]);

  // Startup gave up while the computer was away and has nothing to reconcile: run it again.
  useEffect(() => { if (online && loom.connection === "error") onRestart(); }, [loom.connection, onRestart, online]);

  const openThread = (thread: ThreadRecord) => {
    navigationVersion.current += 1;
    setRelatedOpening(false);
    setAgentOrigin(null);
    setViewKey((key) => key + 1);
    setViewSwapped(false);
    setDraftKey(thread.id);
    setOpen(modeOf(thread));
    setNavigationError("");
    const run = () => void loom.openThread(thread.id).catch((cause) => setNavigationError(cause instanceof Error ? cause.message : String(cause)));
    if (ready) run(); else setAsked({ run });
  };
  // The rows are given one function for good, so a list only draws the rows that changed.
  const opener = useRef(openThread);
  opener.current = openThread;
  const onOpen = useCallback((thread: ThreadRecord) => opener.current(thread), []);
  // The finger on a row is the first word that it will be opened, and the newest ones usually are.
  const { prefetchThread } = loom;
  useEffect(() => {
    if (!online || !ready) return;
    const pressed = (event: Event) => {
      const id = (event.target as Element).closest?.<HTMLElement>("[data-thread]")?.dataset.thread;
      if (id) prefetchThread(id, true);
    };
    document.addEventListener(PRESS_EVENT, pressed);
    return () => document.removeEventListener(PRESS_EVENT, pressed);
  }, [online, prefetchThread, ready]);
  const readAhead = useRef(new Set<string>());
  useEffect(() => {
    if (!online || !ready || open) return;
    const next = threads.filter((thread) => !threadBusy(thread)).slice(0, READ_AHEAD).filter((thread) => !readAhead.current.has(`${thread.id}:${thread.updatedAt}`));
    if (!next.length) return;
    return whenStill(() => {
      for (const thread of next) { readAhead.current.add(`${thread.id}:${thread.updatedAt}`); prefetchThread(thread.id); }
    }, READ_AHEAD_AFTER_MS);
  }, [online, open, prefetchThread, ready, threads]);
  // The other tabs are laid out while nothing happens, one at a time, so the first visit to each is as quick as the next.
  useEffect(() => {
    if (!ready || open) return;
    const next = TABS.find((entry) => !visited.has(entry.key));
    if (!next) return;
    return whenStill(() => startTransition(() => setVisited((current) => new Set(current).add(next.key))), VISIT_AHEAD_MS);
  }, [open, ready, visited]);

  const settlePlace = (next: Place) => {
    setPlace(next);
    writeLastPlace(shell.deviceId, next);
    const run = () => void loom.newThread(next.workspace, next.projectId);
    if (ready) run(); else setAsked({ run });
  };
  const begin = (space: Space, next: Place) => {
    navigationVersion.current += 1;
    setRelatedOpening(false);
    setAgentOrigin(null);
    setViewKey((key) => key + 1);
    setViewSwapped(false);
    setChoosing(null);
    setDraftKey(`new:${space}`);
    setOpen(space);
    setNavigationError("");
    settlePlace(next);
  };
  // Straight to writing, in the project last used; the composer names it and changes it. Only without one to go by is it asked first.
  const startNew = (space: Space) => {
    const next = placeToStart(loom.projects, threads, readLastPlace(shell.deviceId));
    if (next) begin(space, next); else setChoosing(space);
  };

  const openRelated = async (id: string, mode: Space, origin: typeof agentOrigin, failure: string) => {
    const version = ++navigationVersion.current;
    setRelatedOpening(true);
    setNavigationError("");
    try {
      await loom.openThread(id);
      if (version !== navigationVersion.current) return;
      setAgentOrigin(origin);
      setDraftKey(id);
      setViewKey(key => key + 1);
      setViewSwapped(true);
      setOpen(mode);
    } catch (cause) {
      if (version === navigationVersion.current) setNavigationError(`${failure}：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      if (version === navigationVersion.current) setRelatedOpening(false);
    }
  };
  const openAgent = (id: string) => {
    const parentId = loom.active?.thread.id;
    if (!parentId) return;
    void openRelated(id, "chat", { agentId: id, parentId, parentSpace: open || "chat" }, `无法打开子代理 ${id.slice(0, 8)}`);
  };
  const goBack = () => {
    const thread = loom.active?.thread;
    const origin = agentOrigin?.agentId === thread?.id ? agentOrigin : null;
    const parentId = origin?.parentId || (thread?.agentRole ? thread.parentThreadId : null);
    if (parentId && !loom.openingThreadId) {
      const parent = loom.threads.find(entry => entry.id === parentId);
      void openRelated(parentId, origin?.parentSpace || (parent ? modeOf(parent) : "chat"), null, "无法返回父对话");
      return;
    }
    navigationVersion.current += 1;
    setRelatedOpening(false);
    setNavigationError("");
    setOpen(null);
  };

  useEffect(() => {
    if (!open && tab === "now") return;
    // The system Back key: cancelling the event tells the shell it was handled. From a tab it goes to the first one,
    // and only from there does it leave the app.
    const back = (event: Event) => {
      if (event.defaultPrevented || document.querySelector('.m-sheet-host[data-open], .user-message-image-lightbox:not([inert]), .m-branch-content:not([data-branch=closed])')) return;
      if (!open && document.querySelector(".m-project-library[data-back]")) return;
      event.preventDefault();
      if (open) goBack(); else setTab("now");
    };
    window.addEventListener("loom:mobile-back", back);
    return () => window.removeEventListener("loom:mobile-back", back);
  }, [open, tab, agentOrigin, loom.active?.thread, loom.openingThreadId, loom.openThread]);

  // What the app was opened for. A tapped notification names a conversation, which may not be in the list yet.
  const [wanted, setWanted] = useState("");
  const openTarget = useRef({ openThread, openRelated });
  openTarget.current = { openThread, openRelated };
  useEffect(() => {
    if (!wanted) return;
    const thread = loom.threads.find((entry) => entry.id === wanted) ?? threads.find((entry) => entry.id === wanted);
    if (thread) { setWanted(""); openTarget.current.openThread(thread); }
    else if (ready) { setWanted(""); void openTarget.current.openRelated(wanted, "chat", null, "无法打开对话"); }
  }, [wanted, ready, threads, loom.threads]);
  const composer = useRef(startNew);
  composer.current = startNew;
  // What another app shared becomes the draft of a new task; sending it stays the person's own tap.
  const receiveShare = async (share: NonNullable<Incoming["share"]>) => {
    const key = "new:chat";
    const files: File[] = [];
    let missed = share.skipped;
    for (const item of share.files) {
      try {
        const response = await fetch(item.url);
        if (!response.ok) throw new Error(String(response.status));
        files.push(new File([await response.blob()], item.name, { type: item.type }));
      } catch { missed += 1; }
    }
    if (share.text) {
      const before = drafts.text(key);
      drafts.write(key, before.trim() ? `${before}\n${share.text}` : share.text);
    }
    const refused = files.length ? drafts.queue(key).add(files) : [];
    const trouble = [...refused, ...(missed ? [`有 ${missed} 个文件没能带进来`] : [])];
    // Which project it starts in is only known once the computer's list is in: the app may just have been opened for this.
    setAsked({ run: () => {
      composer.current("chat");
      if (trouble.length) setNavigationError(trouble.join("；"));
    } });
  };
  const arrive = useRef(() => {});
  arrive.current = () => {
    const incoming = takeIncoming();
    if (incoming?.threadId) setWanted(incoming.threadId);
    else if (incoming?.share) void receiveShare(incoming.share);
  };
  // Once on the way in, for what opened the app, and again whenever something arrives while it is open.
  useEffect(() => { arrive.current(); return onIncoming(() => arrive.current()); }, []);

  const unsent = drafts.text(`new:${tab === "build" ? "build" : "chat"}`).trim();
  const waitingCount = threads.filter((thread) => thread.status === "waiting_approval").length;
  const tabIndex = TABS.findIndex((entry) => entry.key === tab);
  const companion = useCompanionShown();
  const loading = loom.connection === "connecting" && !threads.length && !offlineNotice;
  // The lists come after what the finger is doing. On the screen a new one is drawn in one go, so that no finger can land
  // between the look whether they are at rest and the change; under a conversation it is drawn when nothing more urgent is.
  const rested = useAtRest(threads);
  const behind = useDeferredValue(rested);
  const listed = open ? behind : rested;
  const lists = useMemo(() => ({ chat: listed.filter((thread) => modeOf(thread) === "chat"), build: listed.filter((thread) => modeOf(thread) === "build") }), [listed, spaces]);
  const draftedIds = listed.filter((thread) => drafts.has(thread.id)).map((thread) => thread.id).join("\n");
  const drafted = useMemo(() => new Set(draftedIds.split("\n")), [draftedIds]);
  const { createProject, projects, projectsError, projectsLoading, refreshProjects, refreshThreads, renameProject, setProjectInstructions, setThreadView, threadView } = loom;
  const library = useMemo<Library>(() => ({ createProject, projects, projectsError, projectsLoading, refreshProjects, refreshThreads, renameProject, setProjectInstructions, setThreadView, threadView }),
    [createProject, projects, projectsError, projectsLoading, refreshProjects, refreshThreads, renameProject, setProjectInstructions, setThreadView, threadView]);
  const beginner = useRef(begin);
  beginner.current = begin;
  const onBegin = useCallback((mode: Space, project: ProjectRecord) => beginner.current(mode, { workspace: project.root, projectId: project.id }), []);
  /** The new-task pill, where there is something to start. */
  const pill = tab !== "more" && tab !== "projects" && !offlineNotice;
  const title = tab === "now" ? shell.deviceName || "Loom" : TABS.find((entry) => entry.key === tab)?.label;
  return (
    <div className="m-app">
      {/* Never `inert` here, nor pointer-events or visibility: all are inherited, so turning one on or off has the browser
          work out every row and every message again, and that stood between the tap and the slide. The screen lies over
          the list, a screen on its way out has a pane over it, and a chosen tab lies over the others: nothing else can be
          touched. */}
      <div className="m-shell" data-covered={open ? "" : undefined} aria-hidden={open ? true : undefined} onFocus={open ? (event) => event.target.blur() : undefined}>
        <header className="m-head">
          <h1><Swap id={title ?? ""}>{title}</Swap></h1>
          <p className={`m-status${online ? "" : " is-off"}`} role="status" aria-label={`${shell.deviceName || "电脑"}${online ? "在线" : shell.socket === "connecting" ? "连接中" : "离线"}`}>
            <span className={`m-dot is-${online ? "on" : shell.socket === "connecting" ? "run" : "idle"}`} aria-hidden="true" />
            {tab === "now" ? null : <span>{shell.deviceName || "电脑"} · </span>}<MotionValue value={online ? "on" : shell.socket}>{online ? "在线" : shell.socket === "connecting" ? "连接中" : "离线"}</MotionValue>
          </p>
        </header>
        <Fold open={offlineNotice && threads.length > 0}><p className="m-banner" role="status"><Roll text={shell.socket === "connecting" ? "正在重新连接…" : "电脑离线，下面是离线前的内容"} /></p></Fold>
        <Fold open={Boolean(navigationError)}><p className="m-alert m-page-alert" role="alert">{navigationError}</p></Fold>
        <main className="m-pages">
          {TABS.map(({ key, label }, index) => {
            const showOffline = offlineNotice && !threads.length && key !== "more";
            return (
              <section
                key={key}
                className="m-body"
                aria-label={label}
                data-companion={companion ? "" : undefined}
                aria-hidden={tab !== key}
                data-side={Math.sign(index - tabIndex)}
                ref={(node) => { if (node) pages.current.set(key, node); else pages.current.delete(key); }}
              >
                <Room>{visited.has(key) ? (
                  <SteadyPage list={key === "chat" || key === "build" ? lists[key] : listed} page={() => pages.current.get(key)}>
                    {showOffline ? <Offline shell={shell} cached={cached} /> : null}
                    {loading && key !== "more" && key !== "projects" ? <Skeleton rows={5} /> : null}
                    {key === "now" ? <UpdateNotice /> : null}
                    {!showOffline && !loading && key === "now" ? <Now threads={listed} drafted={drafted} onOpen={onOpen} /> : null}
                    {!showOffline && !loading && (key === "chat" || key === "build") ? <ThreadList library={library} kind={key} online={online} threads={lists[key]} drafted={drafted} onOpen={onOpen} onError={setNavigationError} /> : null}
                    {key === "projects" ? <MobileProjects library={library} active={tab === "projects" && !open} online={online} threads={listed} onOpen={onOpen} onBegin={onBegin} /> : null}
                    {key === "more" ? <More shell={shell} active={tab === "more"} /> : null}
                  </SteadyPage>
                ) : null}</Room>
              </section>
            );
          })}
        </main>
        {/* A connection that only blinks takes nothing off the screen: the page would grow and shrink under the finger. */}
        <PhoneCompanion holds={!open} low={!pill} />
        <Fold open={pill}>
          <div className="m-new">
            <button type="button" onClick={() => startNew(tab === "build" ? "build" : "chat")}>
              <span><Swap id={`${tab === "build" ? "build" : "task"}${unsent ? ":draft" : ""}`}>{unsent ? `草稿 · ${unsent}` : tab === "build" ? "开始一个建造" : `给${spaced(shell.deviceName || "电脑")}一个新任务`}</Swap></span>
              <i aria-hidden="true"><Plus size={18} strokeWidth={2.25} /></i>
            </button>
          </div>
        </Fold>
        <nav className="m-nav" aria-label="主导航" style={{ "--m-index": TABS.findIndex((entry) => entry.key === tab) } as CSSProperties}>
          <NavCapsule index={TABS.findIndex((entry) => entry.key === tab)} />
          {TABS.map(({ key, label, icon: Icon }) => (
            <button type="button" key={key} data-press="none" aria-label={key === "now" && waitingCount ? `${label}，${waitingCount} 项等你批准` : undefined} aria-current={tab === key ? "page" : undefined} onClick={() => { if (tab === key) pages.current.get(key)?.scrollTo({ top: 0, behavior: "smooth" }); setTab(key); if ((key === "now" || key === "projects") && loom.threadView === "archived") void loom.setThreadView("active").catch((cause) => setNavigationError(String(cause))); }}>
              <i aria-hidden="true">
                <Icon size={23} strokeWidth={1.8} />
                {key === "now" && badge.mounted ? <b className="m-nav-badge" data-phase={badge.phase}><span className="m-nav-badge-count"><TickText value={badgeCount > 9 ? "9+" : String(badgeCount)} /></span></b> : null}
              </i>
              <span>{label}</span>
            </button>
          ))}
        </nav>
      </div>
      {screen.mounted ? (
        <div ref={screenElement} className="m-screen" data-phase={screen.phase} aria-hidden={open ? undefined : true}>
          <ThreadView key={viewKey} loom={loom} shown={Boolean(open)} space={space} online={online} draftKey={draftKey} drafts={drafts} place={place} onPlace={() => setChoosing(open ?? "chat")} swapped={viewSwapped} connecting={shell.socket === "connecting"} waiting={Boolean(asked) && !draftKey.startsWith("new:")} navigationError={navigationError} agentView={Boolean(agentOrigin) && agentOrigin?.agentId === loom.active?.thread.id} onBack={goBack} onMode={(mode) => { setOpen(mode); setDraftKey((key) => key.startsWith("new:") ? `new:${mode}` : key); }} onOpenAgent={openAgent} />
        </div>
      ) : null}
      <ProjectChooser open={Boolean(choosing)} loom={loom} online={online} chosen={open ? place : null} onClose={() => setChoosing(null)} onChoose={(workspace, projectId) => { if (open) { setChoosing(null); settlePlace({ workspace, projectId }); } else begin(chosenSpace, { workspace, projectId }); }} />
    </div>
  );
}

export function MobileApp() {
  const [shell, setShell] = useState<ShellState>(readShellState);
  const [session, setSession] = useState(0);
  const wasPaired = useRef(shell.paired);
  const restart = useCallback(() => setSession((value) => value + 1), []);
  useEffect(() => onShellState(setShell), []);
  useEffect(() => {
    if (shell.paired && !wasPaired.current) restart();
    wasPaired.current = shell.paired;
  }, [restart, shell.paired]);
  if (!shell.paired) return <Pair removed={Boolean(shell.removed)} />;
  return <Session key={`${session}:${shell.deviceId}`} shell={shell} onRestart={restart} />;
}
