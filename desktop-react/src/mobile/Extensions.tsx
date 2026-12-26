import { useCallback, useEffect, useState } from "react";
import { ChevronRight, Layers } from "../components/icons";
import { confirmBiometric } from "./mobileBridge";
import { Sheet } from "./Sheet";

type Plugin = { name: string; description?: string; enabled: boolean; status?: string; error?: string; activeSkills?: number };
type Server = { name: string; enabled: boolean; editable?: boolean; connected?: boolean; tool_count?: number; error?: string; plugin?: string };

/** Plugins (which bring the skills) and MCP servers: what is on, and turning one off or on. Installing stays at the computer. */
export function Extensions({ online }: { online: boolean }) {
  const [open, setOpen] = useState(false);
  const [plugins, setPlugins] = useState<Plugin[] | null>(null);
  const [servers, setServers] = useState<Server[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const close = useCallback(() => setOpen(false), []);
  const read = useCallback(async () => {
    try {
      const [plugin, mcp] = await Promise.all([window.loom.call<{ plugins: Plugin[] }>("plugin/list", {}), window.loom.call<{ servers: Server[] }>("mcp/list", {})]);
      setPlugins(plugin.plugins); setServers(mcp.servers); setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }, []);
  useEffect(() => { if (open && online) void read(); }, [open, online, read]);
  const change = async (method: string, params: Record<string, unknown>) => {
    if (busy || !(await confirmBiometric("改动电脑上的扩展"))) return;
    setBusy(true); setError("");
    try { await window.loom.call(method, params); await read(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const row = (key: string, name: string, detail: string, enabled: boolean, locked: boolean, onClick: () => void) => (
    <button type="button" role="switch" aria-checked={enabled} className="m-row" key={key} disabled={!online || busy || locked} onClick={onClick}>
      <span className="m-row-text"><strong>{name}</strong><small>{detail}</small></span>
      <i className="m-switch" aria-hidden="true" />
    </button>
  );
  return (
    <>
      <button type="button" className="m-row" disabled={!online} onClick={() => setOpen(true)}>
        <span className="m-row-icon" aria-hidden="true"><Layers size={20} strokeWidth={1.75} /></span>
        <span className="m-row-text"><strong>插件、技能与 MCP</strong><small>查看和开关</small></span>
        <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
      </button>
      <Sheet tall open={open} label="插件、技能与 MCP" onClose={close}>
        {plugins?.length ? <>
          <h2 className="m-sheet-title">插件</h2>
          <div className="m-rows">{plugins.map((plugin) => row(plugin.name, plugin.name, plugin.error || [plugin.activeSkills ? `${plugin.activeSkills} 个技能` : "", plugin.description].filter(Boolean).join(" · "), plugin.enabled, false, () => void change("plugin/manage", { name: plugin.name, action: plugin.enabled ? "disable" : "enable" })))}</div>
        </> : null}
        {servers.length ? <>
          <h2 className="m-sheet-title">MCP 服务器</h2>
          <div className="m-rows">{servers.map((server) => row(server.name, server.name, server.error || (server.plugin ? `随插件 ${server.plugin}` : server.connected ? `已连接 · ${server.tool_count ?? 0} 个工具` : "未连接"), server.enabled, !server.editable, () => void change("mcp/manage", { name: server.name, action: "toggle" })))}</div>
        </> : null}
        {plugins && !plugins.length && !servers.length ? <p className="m-note">电脑上还没有插件或 MCP 服务器。</p> : null}
        <p className="m-note">安装、删除和填写密钥请在电脑上操作。</p>
        {!plugins && !error ? <p className="m-note">正在读取…</p> : null}
        {error ? <p className="m-alert" role="alert">{error}</p> : null}
      </Sheet>
    </>
  );
}
