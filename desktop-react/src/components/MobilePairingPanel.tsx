import qrcode from "qrcode-generator";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import type { AccountDevices } from "../types/loom";
import "./mobile-pairing.css";

type Pairing = { pairId: string; code: string; deadline: number; lifetime: number };
type Claim = { phoneName: string; confirmCode: string };
type Phone = AccountDevices["phones"][number];

const POLL_MS = 1500;

const COPY = {
  en: {
    title: "Devices", intro: "Send messages and approve actions from your phone. The work still runs on this computer.",
    add: "Add phone", adding: "Preparing…", addTitle: "Connect a phone", addHint: "Install Loom on your phone, then show a code here to pair it.", scanTitle: "Scan with your phone", steps: ["Open Loom on your phone", "Tap Scan QR code", "Point the camera at this code"], scan: "Scan this code with Loom on your phone.", expires: (s: number) => `Expires in ${s} s`,
    expired: "The code expired.", retry: "Show a new code", cancel: "Cancel",
    confirm: (name: string) => `Allow “${name}” to control this computer?`, compare: "Check that your phone shows the same number.",
    allow: "Allow", deny: "Deny", done: "Phone added.", phones: "Trusted phones", none: "No phones yet.",
    trustNote: "A trusted phone can control every online computer on this account.",
    revoke: "Remove", confirmRevoke: "Confirm removal", keep: "Keep", lastUsed: "Last used", paired: "Paired", desktopOnly: "Pair a phone from the Loom desktop app.",
    computers: "Computers", thisComputer: "This computer", online: "Online", lastSeen: "Last seen", forget: "Clear",
    history: "Removed phones", removedAt: "Removed", noComputers: "No computers yet.",
    awake: "Keep this computer awake", awakeHint: "A sleeping computer cannot be reached from the phone. The screen may still turn off; closing a laptop lid still sleeps.", turnOn: "Turn on", turnOff: "Turn off",
    getApp: "Get the Android app", getHint: "Scan with your phone's camera to download Loom, then open the file to install it.", getQr: "Download code for the Android app", showQr: "Show download code", hideQr: "Hide",
    crashed: "The app last closed unexpectedly", noNotifications: "Notifications are off on this phone", restricted: "Battery optimization may stop it in the background",
  },
  zh: {
    title: "设备", intro: "在手机上发消息、批准操作，工作仍在这台电脑上运行。",
    add: "添加手机", adding: "正在准备…", addTitle: "连接一部手机", addHint: "先在手机上安装 Loom，再在这里显示配对二维码。", scanTitle: "用手机扫描", steps: ["在手机上打开 Loom", "点「扫描二维码」", "对准左边的二维码"], scan: "用手机上的 Loom 扫描这个二维码。", expires: (s: number) => `${s} 秒后失效`,
    expired: "二维码已失效。", retry: "换一个二维码", cancel: "取消",
    confirm: (name: string) => `允许“${name}”控制这台电脑吗？`, compare: "确认手机上显示的是同一个数字。",
    allow: "允许", deny: "拒绝", done: "手机已添加。", phones: "受信任的手机", none: "还没有配对手机。",
    trustNote: "受信任的手机可以控制这个账号下所有在线的电脑。",
    revoke: "移除", confirmRevoke: "确认移除", keep: "保留", lastUsed: "最近使用", paired: "配对于", desktopOnly: "请在 Loom 桌面端配对手机。",
    computers: "这个账号的电脑", thisComputer: "这台电脑", online: "在线", lastSeen: "最近在线", forget: "清除",
    history: "历史设备", removedAt: "移除于", noComputers: "还没有电脑。",
    awake: "让这台电脑保持唤醒", awakeHint: "电脑休眠后手机就连不上。屏幕仍可以熄灭；合上笔记本盖子仍会休眠。", turnOn: "开启", turnOff: "关闭",
    getApp: "下载手机版（安卓）", getHint: "用手机相机扫码下载 Loom，下载完打开安装包即可安装。", getQr: "手机版下载二维码", showQr: "显示下载二维码", hideQr: "收起",
    crashed: "手机应用上次异常退出", noNotifications: "手机上关闭了通知", restricted: "电池优化可能让它在后台被结束",
  },
} as const;

/** What the phone said about itself, in one line. */
function phoneLine(info: NonNullable<Phone["info"]>): string {
  return [info.model, info.harmony ? `HarmonyOS ${info.harmony}` : info.android ? `Android ${info.android}` : "", info.app_version ? `Loom ${info.app_version}` : ""].filter(Boolean).join(" · ");
}

function QrCode({ value, label }: { value: string; label: string }) {
  const svg = useMemo(() => {
    const code = qrcode(0, "M");
    code.addData(value);
    code.make();
    return code.createSvgTag({ cellSize: 5, margin: 0, scalable: true });
  }, [value]);
  return <div className="dvc-qr" role="img" aria-label={label} dangerouslySetInnerHTML={{ __html: svg }} />;
}

export function MobilePairingPanel() {
  const { language } = useI18n();
  const copy = COPY[language === "zh-CN" ? "zh" : "en"];
  const bridge = window.loom;
  const available = typeof bridge?.mobilePairStart === "function";
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [claim, setClaim] = useState<Claim | null>(null);
  const [devices, setDevices] = useState<AccountDevices>({ computers: [], phones: [], history: [] });
  const [revoking, setRevoking] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [release, setRelease] = useState<{ versionName: string; size: number; url: string } | null>(null);
  const [showRelease, setShowRelease] = useState(false);
  const [awake, setAwake] = useState<boolean | null>(null);
  const decided = useRef(false);

  const fail = (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause));
  const reset = () => { setPairing(null); setClaim(null); decided.current = false; };

  const loadPhones = useCallback(async () => {
    if (!available) return;
    try {
      const next = await bridge.accountDevices?.();
      if (next) setDevices(next);
    } catch (cause) { fail(cause); }
  }, [available, bridge]);

  useEffect(() => { void loadPhones(); }, [loadPhones]);
  // Nothing published, or no way to ask: the page simply offers no download.
  useEffect(() => { void bridge?.mobileAppRelease?.().then(setRelease, () => {}); }, [bridge]);

  useEffect(() => { void bridge?.keepAwake?.().then(setAwake, () => {}); }, [bridge]);

  const start = async () => {
    setBusy(true); setError(""); setNotice(""); reset();
    try {
      const issued = await bridge.mobilePairStart!();
      setPairing({ pairId: issued.pairId, code: issued.code, deadline: Date.now() + issued.expiresIn * 1000, lifetime: issued.expiresIn * 1000 });
      setNow(Date.now());
    } catch (cause) { fail(cause); }
    finally { setBusy(false); }
  };

  const expired = Boolean(pairing && now >= pairing.deadline);

  useEffect(() => {
    if (!pairing || expired || claim) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
      void bridge.mobilePairStatus!(pairing.pairId).then((status) => {
        if (status.state === "claimed") setClaim({ phoneName: status.phoneName, confirmCode: status.confirmCode });
      }).catch(() => {});
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [bridge, claim, expired, pairing]);

  const decide = async (approve: boolean) => {
    if (!pairing || decided.current) return;
    decided.current = true;
    setBusy(true); setError("");
    try {
      await bridge.mobilePairDecide!(pairing.pairId, approve);
      if (approve) setNotice(copy.done);
      reset();
      // The phone turns its approval into a session on its next poll.
      window.setTimeout(() => void loadPhones(), POLL_MS * 3);
    } catch (cause) { decided.current = false; fail(cause); }
    finally { setBusy(false); }
  };

  const revoke = async (phone: Phone) => {
    setError("");
    setRevoking("");
    try { await bridge.mobileDeviceRevoke!(phone.id); await loadPhones(); } catch (cause) { fail(cause); }
  };

  const forget = async (kind: "phone" | "computer", id: string) => {
    setError("");
    try { await bridge.accountDeviceForget!(kind, id); await loadPhones(); } catch (cause) { fail(cause); }
  };

  const when = (seconds: number) => new Date(seconds * 1000).toLocaleString();

  if (!available) return <p className="dvc-note">{copy.desktopOnly}</p>;

  return (
    <div className="dvc">
      <div className="settings-page-heading"><div><h1>{copy.title}</h1><p>{copy.intro}</p></div></div>

      {claim ? (
        <section className="dvc-panel is-confirm" key="confirm" aria-live="polite">
          <strong className="dvc-code" aria-label={claim.confirmCode}>{claim.confirmCode.split("").map((digit, index) => <span aria-hidden="true" key={index}>{digit}</span>)}</strong>
          <div className="dvc-copy">
            <h2>{copy.confirm(claim.phoneName)}</h2>
            <p>{copy.compare}</p>
            <div className="dvc-actions">
              <button type="button" className="dvc-button is-primary" disabled={busy} onClick={() => void decide(true)}>{copy.allow}</button>
              <button type="button" className="dvc-button" disabled={busy} onClick={() => void decide(false)}>{copy.deny}</button>
            </div>
          </div>
        </section>
      ) : pairing && !expired ? (
        <section className="dvc-panel is-code" key="code">
          <div className="dvc-qr-frame">
            <QrCode value={pairing.code} label={copy.scan} />
            <i className="dvc-time" aria-hidden="true" style={{ transform: `scaleX(${Math.max(0, (pairing.deadline - now) / (pairing.lifetime))})` }} />
          </div>
          <div className="dvc-copy">
            <h2>{copy.scanTitle}</h2>
            <ol>{copy.steps.map((step) => <li key={step}>{step}</li>)}</ol>
            <small>{copy.expires(Math.max(0, Math.ceil((pairing.deadline - now) / 1000)))}</small>
            <div className="dvc-actions"><button type="button" className="dvc-button" onClick={reset}>{copy.cancel}</button></div>
          </div>
        </section>
      ) : (
        <section className="dvc-panel is-idle" key="idle">
          <div className="dvc-copy">
            <h2>{pairing ? copy.expired : copy.addTitle}</h2>
            <p>{copy.addHint}</p>
          </div>
          <button type="button" className="dvc-button is-primary" disabled={busy} onClick={() => void start()}>{busy ? copy.adding : pairing ? copy.retry : copy.add}</button>
        </section>
      )}

      {awake !== null ? (
        <section className="dvc-panel is-idle">
          <div className="dvc-copy">
            <h2>{copy.awake}</h2>
            <p>{copy.awakeHint}</p>
          </div>
          <button type="button" className={`dvc-button${awake ? " is-primary" : ""}`} aria-pressed={awake} onClick={() => void bridge.setKeepAwake!(!awake).then(setAwake, fail)}>{awake ? copy.turnOff : copy.turnOn}</button>
        </section>
      ) : null}

      {release ? (
        <section className="dvc-panel is-idle is-get">
          <div className="dvc-copy">
            <h2>{copy.getApp}</h2>
            <p>{copy.getHint}</p>
            <small>{[release.versionName ? `v${release.versionName}` : "", release.size ? `${(release.size / 1048576).toFixed(1)} MB` : ""].filter(Boolean).join(" · ")}</small>
          </div>
          {showRelease ? <QrCode value={release.url} label={copy.getQr} /> : null}
          <button type="button" className="dvc-button" aria-expanded={showRelease} onClick={() => setShowRelease(!showRelease)}>{showRelease ? copy.hideQr : copy.showQr}</button>
        </section>
      ) : null}

      {notice ? <p className="dvc-note" role="status">{notice}</p> : null}
      {error ? <p className="dvc-note is-error" role="alert">{error}</p> : null}

      <section className="dvc-list">
        <h2>{copy.phones}</h2>
        {devices.phones.length ? (
          <div className="dvc-rows">
            {devices.phones.map((phone) => (
              <div className="dvc-phone" key={phone.id}>
                <i className={`dvc-dot${phone.online ? " is-online" : ""}`} aria-hidden="true" />
                <div>
                  <strong>{phone.name}</strong>
                  <small>{phone.online ? copy.online : `${copy.lastUsed} · ${when(phone.last_used_at)}`} · {copy.paired} {new Date(phone.created_at * 1000).toLocaleDateString()}</small>
                  {phone.info && phoneLine(phone.info) ? <small>{phoneLine(phone.info)}</small> : null}
                  {phone.info?.notifications === false ? <small className="dvc-warn">{copy.noNotifications}</small> : null}
                  {phone.info?.battery_unrestricted === false ? <small className="dvc-warn">{copy.restricted}</small> : null}
                  {phone.info?.crash ? <details className="dvc-crash"><summary>{copy.crashed}{phone.info.crash_at ? ` · ${when(phone.info.crash_at)}` : ""}</summary><pre>{phone.info.crash}</pre></details> : null}
                </div>
                {revoking === phone.id ? (
                  <span className="dvc-row-actions">
                    <button type="button" className="dvc-button" onClick={() => setRevoking("")}>{copy.keep}</button>
                    <button type="button" className="dvc-button is-danger" onClick={() => void revoke(phone)}>{copy.confirmRevoke}</button>
                  </span>
                ) : <button type="button" className="dvc-button" onClick={() => setRevoking(phone.id)}>{copy.revoke}</button>}
              </div>
            ))}
          </div>
        ) : <p className="dvc-note">{copy.none}</p>}
        {devices.phones.length ? <p className="dvc-note">{copy.trustNote}</p> : null}
      </section>

      <section className="dvc-list">
        <h2>{copy.computers}</h2>
        {devices.computers.length ? (
          <div className="dvc-rows">
            {devices.computers.map((computer) => (
              <div className="dvc-phone" key={computer.id}>
                <i className={`dvc-dot${computer.online ? " is-online" : ""}`} aria-hidden="true" />
                <div>
                  <strong>{computer.name || computer.id.slice(0, 8)}{computer.id === devices.thisComputer ? <em>{copy.thisComputer}</em> : null}</strong>
                  <small>{computer.online ? copy.online : `${copy.lastSeen} · ${when(computer.last_seen_at)}`}{computer.version ? ` · Loom ${computer.version}` : ""}</small>
                </div>
                {!computer.online && computer.id !== devices.thisComputer ? <button type="button" className="dvc-button" onClick={() => void forget("computer", computer.id)}>{copy.forget}</button> : null}
              </div>
            ))}
          </div>
        ) : <p className="dvc-note">{copy.noComputers}</p>}
      </section>

      {devices.history.length ? (
        <section className="dvc-list">
          <h2>{copy.history}</h2>
          <div className="dvc-rows">
            {devices.history.map((phone) => (
              <div className="dvc-phone" key={phone.id}>
                <div><strong>{phone.name}</strong><small>{copy.removedAt} {when(phone.removed_at)}</small></div>
                <button type="button" className="dvc-button" onClick={() => void forget("phone", phone.id)}>{copy.forget}</button>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
