import { useCallback, useEffect, useState } from "react";
import { ChevronRight, ShieldCheck } from "../components/icons";
import { confirmBiometric } from "./mobileBridge";
import { Sheet } from "./Sheet";

type Rule = { prefix: string[]; sandbox: string; exact?: boolean };
type Saved = { available: boolean; projects: Array<{ root: string; rules: Rule[] }> };

const folderName = (root: string) => root.split(/[\\/]/).filter(Boolean).pop() || root;

/** The commands a project was told never to ask about again, so that "always allow" can be taken back from here. */
export function ApprovalRules({ online }: { online: boolean }) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const close = useCallback(() => setOpen(false), []);
  const read = useCallback(async () => {
    try { setSaved(await window.loom.call<Saved>("approvalRules/list", {})); setError(""); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }, []);
  useEffect(() => { if (open && online) void read(); }, [open, online, read]);
  const remove = async (workspace: string, rule: Rule) => {
    if (busy || !(await confirmBiometric("删除已保存的审批规则"))) return;
    setBusy(true);
    try {
      await window.loom.call("approvalRules/remove", { workspace, prefix: rule.prefix, sandbox: rule.sandbox, exact: Boolean(rule.exact) });
      await read();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return (
    <>
      <button type="button" className="m-row" disabled={!online} onClick={() => setOpen(true)}>
        <span className="m-row-icon" aria-hidden="true"><ShieldCheck size={20} strokeWidth={1.75} /></span>
        <span className="m-row-text"><strong>审批规则</strong><small>不再询问的命令</small></span>
        <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
      </button>
      <Sheet tall open={open} label="审批规则" onClose={close}>
        {saved?.projects.map((project) => (
          <div key={project.root}>
            <h2 className="m-sheet-title">{folderName(project.root)}</h2>
            <p className="m-path">{project.root}</p>
            <div className="m-rows">
              {project.rules.map((rule) => (
                <button type="button" className="m-row is-danger" disabled={busy || !online} key={`${rule.sandbox}:${rule.exact ? 1 : 0}:${rule.prefix.join(" ")}`} aria-label={`删除规则 ${rule.prefix.join(" ")}`} onClick={() => void remove(project.root, rule)}>
                  <span className="m-row-text"><strong>{rule.prefix.join(" ")}</strong><small>{rule.exact ? "仅这条完整命令" : "以此开头的命令"} · 点按删除</small></span>
                </button>
              ))}
            </div>
          </div>
        ))}
        {saved && !saved.projects.length ? <p className="m-note">{saved.available ? "没有保存的规则。" : "电脑端没有启用审批规则。"}</p> : null}
        {!saved && !error ? <p className="m-note">正在读取…</p> : null}
        {error ? <p className="m-alert" role="alert">{error}</p> : null}
      </Sheet>
    </>
  );
}
