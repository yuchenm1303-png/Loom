// This phone and the app on it: keeping the app up to date, what the phone lets Loom do, and what it is.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Bell, ChevronRight, Download, Info, Lock, Sun } from "../components/icons";
import { AnimatedFold } from "../motion/AnimatedFold";
import type { PhoneInfo } from "../types/loom";
import { ago } from "./ago";
import {
  checkUpdate,
  downloadUpdate,
  installUpdate,
  onPhoneSettings,
  onUpdate,
  openAutostartSettings,
  openNotificationSettings,
  readConnectionLog,
  readDeviceInfo,
  readDiagnostics,
  readShellState,
  readUpdate,
  requestBatteryExemption,
  setAppLock,
  setStayConnected,
  type UpdateState,
} from "./mobileBridge";
import { Sheet } from "./Sheet";
import { chooseTheme } from "./phoneTheme";

const ICON = { size: 20, strokeWidth: 1.75 } as const;

/** Null in an app from before it could update itself. */
export function useUpdate(): UpdateState | null {
  const [update, setUpdate] = useState(readUpdate);
  useEffect(() => { setUpdate(readUpdate()); return onUpdate(setUpdate); }, []);
  return update;
}

/** Read when the page is looked at, and again each time the person comes back from a settings page of the system. */
function useDeviceInfo(active: boolean): [PhoneInfo | null, () => void] {
  const [info, setInfo] = useState<PhoneInfo | null>(null);
  const read = useCallback(() => setInfo(readDeviceInfo()), []);
  useEffect(() => {
    if (!active) return;
    read();
    return onPhoneSettings(read);
  }, [active, read]);
  return [info, read];
}

const megabytes = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;

function systemOf(info: PhoneInfo): string {
  if (info.harmony) return `HarmonyOS ${info.harmony}`;
  return info.android ? `Android ${info.android}` : "";
}

/** What a phone said about itself, in the list of the account's phones. `name`: what the row is already called, which
 *  most often is the model. */
export function phoneLine(info: PhoneInfo | undefined, name = ""): string {
  return info ? [info.model && name.includes(info.model) ? "" : info.model, systemOf(info), info.app_version ? `v${info.app_version}` : ""].filter(Boolean).join(" · ") : "";
}

function updateLine(update: UpdateState): string {
  switch (update.phase) {
    case "checking": return "正在检查…";
    case "downloading": return `正在下载 ${update.progress}%`;
    case "available": return `有新版本 v${update.latest?.versionName}`;
    case "ready": return `v${update.latest?.versionName} 已下载好`;
    case "latest": return "已是最新版本";
    case "failed": return update.message;
    default: return "";
  }
}

/** A newer version, said where the app opens; it is quiet when there is none. */
export function UpdateNotice() {
  const update = useUpdate();
  const latest = update?.latest;
  const phase = update?.phase;
  const shown = Boolean(latest) && (phase === "available" || phase === "downloading" || phase === "ready" || phase === "failed");
  return (
    <AnimatedFold open={shown} appear={false}>
      {update && latest ? (
        <div className="m-rows">
          <button type="button" className="m-row is-accent" disabled={phase === "downloading"} onClick={phase === "ready" ? installUpdate : downloadUpdate}>
            <span className="m-row-icon" aria-hidden="true"><Download {...ICON} /></span>
            <span className="m-row-text">
              <strong>{phase === "ready" ? "安装新版本" : "Loom 有新版本"} v{latest.versionName}</strong>
              <small>{update.message || (phase === "ready" ? "点按安装" : phase === "downloading" ? `正在下载 ${update.progress}%` : `点按下载 · ${megabytes(latest.size)}`)}</small>
              {phase === "downloading" ? <span className="m-meter" aria-hidden="true"><i style={{ transform: `scaleX(${update.progress / 100})` }} /></span> : null}
            </span>
            <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
          </button>
        </div>
      ) : null}
    </AnimatedFold>
  );
}

function UpdateSheet({ open, update, onClose }: { open: boolean; update: UpdateState; onClose(): void }) {
  const { phase, latest, current } = update;
  const fetchable = latest && (phase === "available" || phase === "failed");
  return (
    <Sheet open={open} label="版本与更新" onClose={onClose}>
      <div className="m-rows">
        <div className="m-row is-static"><span className="m-row-text"><strong>当前版本</strong><small>v{current.versionName} · 构建 {update.page ?? current.versionCode}</small></span></div>
        <div className="m-row is-static" role="status">
          <span className="m-row-text">
            <strong>{updateLine(update) || "还没有检查过更新"}</strong>
            <small>{update.checkedAt ? `上次检查：${ago(update.checkedAt)}` : "打开应用时会自动检查"}</small>
            {phase === "downloading" ? <span className="m-meter" aria-hidden="true"><i style={{ transform: `scaleX(${update.progress / 100})` }} /></span> : null}
          </span>
        </div>
      </div>
      {phase === "ready" && update.message ? <p className="m-alert" role="alert">{update.message}</p> : null}
      {latest?.notes ? latest.notes.split("\n").filter(Boolean).map((line, index) => <p className="m-note" key={index}>{line}</p>) : null}
      {phase === "ready" ? (
        <button type="button" className="m-button is-primary is-block" onClick={installUpdate}>安装 v{latest?.versionName}</button>
      ) : fetchable ? (
        <button type="button" className="m-button is-primary is-block" onClick={downloadUpdate}>下载 · {megabytes(latest.size)}</button>
      ) : (
        <button type="button" className="m-button is-tint is-block" disabled={phase === "checking" || phase === "downloading"} onClick={checkUpdate}>检查更新</button>
      )}
      <p className="m-note">大多数更新会自动生效，不用安装。需要安装时由系统确认，第一次需要允许 Loom 安装应用。华为手机如果提示拦截，请先在设置里关闭“纯净模式”。</p>
    </Sheet>
  );
}

function AlertsSheet({ open, info, onChange, onClose }: { open: boolean; info: PhoneInfo; onChange(): void; onClose(): void }) {
  const staying = Boolean(info.stay_connected);
  const huawei = /huawei|honor/i.test(`${info.manufacturer} ${info.brand}`);
  return (
    <Sheet open={open} label="通知与后台" onClose={onClose}>
      <div className="m-rows">
        <button type="button" className="m-row" onClick={openNotificationSettings}>
          <span className="m-row-text"><strong>通知</strong><small>{info.notifications ? "已开启" : "已关闭，任务等你批准时不会提醒"}</small></span>
          <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
        </button>
        <button type="button" className="m-row" onClick={requestBatteryExemption}>
          <span className="m-row-text"><strong>电池优化</strong><small>{info.battery_unrestricted ? "不受限制" : "系统可能在后台结束 Loom"}</small></span>
          <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
        </button>
        {huawei ? (
          <button type="button" className="m-row" onClick={openAutostartSettings}>
            <span className="m-row-text"><strong>应用启动管理</strong><small>改为手动管理，并允许后台活动</small></span>
            <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
          </button>
        ) : null}
        <button type="button" role="switch" aria-checked={staying} className="m-row" onClick={() => { setStayConnected(!staying); onChange(); }}>
          <span className="m-row-text"><strong>常驻连接</strong><small>{staying ? "一直保持，通知栏常驻一条" : "只在有任务时保持"}</small></span>
          <i className="m-switch" aria-hidden="true" />
        </button>
      </div>
      {huawei ? <p className="m-note">华为手机要让 Loom 在后台和开机后继续运行：进“应用启动管理”，找到 Loom，关掉“自动管理”，在弹窗里打开“允许自启动”“允许关联启动”“允许后台活动”。</p> : null}
      <p className="m-note">有任务在跑时，Loom 会在后台保持连接，需要批准或做完时提醒你。打开常驻连接后，电脑上新开的任务也能提醒到手机，会多耗一些电。</p>
    </Sheet>
  );
}

/** Everything a person would be asked when something on this phone does not work, as text to send. */
function diagnosticsText(info: PhoneInfo): string {
  const shell = readShellState();
  const kept = readDiagnostics();
  const when = (at: number) => new Date(at).toLocaleString();
  return [
    "Loom 手机诊断",
    `设备：${[info.manufacturer, info.model].filter(Boolean).join(" ")}（${[systemOf(info), info.harmony ? `Android ${info.android}` : "", `SDK ${info.sdk}`].filter(Boolean).join("，")}）`,
    `系统版本号：${info.rom ?? ""}`,
    `应用：v${info.app_version} 构建 ${info.app_build}${info.build_source ? ` 源码 ${info.build_source.slice(0, 8)}` : ""}`,
    `网页内核：${info.webview ?? ""}`,
    `屏幕：${info.screen ?? ""} ${info.refresh_hz ?? ""} Hz`,
    `通知：${info.notifications ? "开" : "关"}；电池优化：${info.battery_unrestricted ? "不受限制" : "受限制"}；常驻连接：${info.stay_connected ? "开" : "关"}`,
    `连接：${shell.socket}，电脑${shell.online ? "在线" : "不在线"}`,
    "",
    "最近的连接记录：",
    ...readConnectionLog().slice(0, 30).map((entry) => `  ${when(entry.at)} ${entry.event} ${entry.detail}`.trimEnd()),
    ...(kept?.crash ? ["", `上次异常退出（${when(kept.crash.at)}，v${kept.crash.version}）：`, kept.crash.trace] : []),
    ...(kept?.page.length ? ["", "页面错误：", ...kept.page.map((entry) => `  ${when(entry.at)} ${entry.message}`)] : []),
  ].join("\n");
}

function AboutSheet({ open, info, onClose }: { open: boolean; info: PhoneInfo; onClose(): void }) {
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  const crash = open ? readDiagnostics()?.crash : null;
  useEffect(() => { if (open) setCopied(""); }, [open]);
  const rows: Array<[string, string]> = [
    ["型号", [info.brand || info.manufacturer, info.model].filter(Boolean).join(" ")],
    ["系统", [systemOf(info), info.harmony && info.android ? `Android ${info.android}` : ""].filter(Boolean).join(" · ")],
    ["Loom", `v${info.app_version} · 构建 ${info.app_build}`],
    ["屏幕", [info.screen?.replace("x", " × "), info.refresh_hz ? `${info.refresh_hz} Hz` : ""].filter(Boolean).join(" · ")],
    ["网页内核", info.webview ?? ""],
    ["处理器", info.abi ?? ""],
  ];
  const copy = () => void window.loom.writeClipboardText(diagnosticsText(info)).then(() => setCopied("yes"), () => setCopied("no"));
  return (
    <Sheet open={open} label="关于这部手机" onClose={onClose}>
      <div className="m-rows">
        {rows.filter(([, value]) => value).map(([name, value]) => (
          <div className="m-row is-static" key={name}><span className="m-row-text"><strong>{name}</strong><small>{value}</small></span></div>
        ))}
      </div>
      {crash ? <p className="m-note">Loom 在{ago(crash.at)}异常退出过，详情会一起复制。</p> : null}
      <button type="button" className="m-button is-tint is-block" onClick={copy}>{copied === "yes" ? "已复制" : copied === "no" ? "复制失败，再试一次" : "复制诊断信息"}</button>
      <p className="m-note">型号、系统、版本和上面几项开关会记在你的账户里，用来在电脑上查看这部手机的情况。不含序列号、IMEI 或广告标识。上次异常退出的代码位置也会记下；连接记录和页面错误只在你复制时离开手机。</p>
    </Sheet>
  );
}

type Opened = "update" | "alerts" | "about" | null;

/** The rows of this phone's own settings, for the "这部手机" group. Each opens a sheet. */
export function PhoneRows({ active }: { active: boolean }) {
  const update = useUpdate();
  const [info, readInfo] = useDeviceInfo(active);
  const [opened, setOpened] = useState<Opened>(null);
  const [light, setLight] = useState(() => document.documentElement.dataset.loomTheme === "light");
  const close = useCallback(() => setOpened(null), []);
  const row = (key: Exclude<Opened, null>, icon: ReactNode, title: string, detail: string, tone = "") => (
    <button type="button" className={`m-row${tone}`} onClick={() => setOpened(key)}>
      <span className="m-row-icon" aria-hidden="true">{icon}</span>
      <span className="m-row-text"><strong>{title}</strong>{detail ? <small>{detail}</small> : null}</span>
      <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
    </button>
  );
  const newer = update?.latest && update.phase !== "latest";
  return (
    <>
      {update ? row("update", <Download {...ICON} />, "版本与更新", updateLine(update) || `v${update.current.versionName}`, newer ? " is-accent" : "") : null}
      {info ? row("alerts", <Bell {...ICON} />, "通知与后台", info.notifications === false ? "通知已关闭" : info.stay_connected ? "常驻连接已开启" : "通知已开启") : null}
      {info && info.app_lock !== undefined ? (
        <button type="button" role="switch" aria-checked={info.app_lock} className="m-row" onClick={() => setAppLock(!info.app_lock)}>
          <span className="m-row-icon" aria-hidden="true"><Lock {...ICON} /></span>
          <span className="m-row-text"><strong>应用锁</strong><small>{info.app_lock ? "打开时验证指纹或锁屏密码" : "关闭"}</small></span>
          <i className="m-switch" aria-hidden="true" />
        </button>
      ) : null}
      <button type="button" role="switch" aria-checked={light} className="m-row" onClick={() => { chooseTheme(light ? "dark" : "light"); setLight(!light); }}>
        <span className="m-row-icon" aria-hidden="true"><Sun {...ICON} /></span>
        <span className="m-row-text"><strong>浅色外观</strong><small>{light ? "已开启" : "现在是深色"}</small></span>
        <i className="m-switch" aria-hidden="true" />
      </button>
      {info ? row("about", <Info {...ICON} />, "关于这部手机", [info.model, systemOf(info)].filter(Boolean).join(" · ")) : null}
      {update ? <UpdateSheet open={opened === "update"} update={update} onClose={close} /> : null}
      {info ? <AlertsSheet open={opened === "alerts"} info={info} onChange={readInfo} onClose={close} /> : null}
      {info ? <AboutSheet open={opened === "about"} info={info} onClose={close} /> : null}
    </>
  );
}
