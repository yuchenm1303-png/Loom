import { useCallback, useEffect, useState } from "react";
import { ChevronRight, History } from "../components/icons";
import { confirmBiometric } from "./mobileBridge";
import { Sheet } from "./Sheet";

type Memory = { memory_id: string; scope: string; category: string; text: string };

/** What Loom remembers for this conversation and its project; anything wrong can be forgotten from here. */
export function Memories({ threadId, online }: { threadId: string; online: boolean }) {
  const [open, setOpen] = useState(false);
  const [memories, setMemories] = useState<Memory[] | null>(null);
  const [armed, setArmed] = useState("");
  const [error, setError] = useState("");
  const close = useCallback(() => { setOpen(false); setArmed(""); }, []);
  const read = useCallback(async () => {
    try { setMemories((await window.loom.call<{ memories: Memory[] }>("memory/list", { threadId })).memories); setError(""); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }, [threadId]);
  useEffect(() => { if (open && online) void read(); }, [open, online, read]);
  const forget = async (memoryId: string) => {
    if (armed !== memoryId) { setArmed(memoryId); return; }
    if (!(await confirmBiometric("删除一条记忆"))) return;
    try { await window.loom.call("memory/forget", { threadId, memoryId }); setArmed(""); await read(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return (
    <>
      <button type="button" className="m-row" disabled={!online} onClick={() => setOpen(true)}>
        <span className="m-row-icon" aria-hidden="true"><History size={20} strokeWidth={1.75} /></span>
        <span className="m-row-text"><strong>记忆</strong><small>Loom 记住了什么</small></span>
        <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
      </button>
      <Sheet tall open={open} label="记忆" onClose={close}>
        <div className="m-rows">
          {memories?.map((memory) => (
            <button type="button" className={`m-row${armed === memory.memory_id ? " is-danger" : ""}`} disabled={!online} key={memory.memory_id} onClick={() => void forget(memory.memory_id)}>
              <span className="m-row-text"><strong className="m-prewrap">{memory.text}</strong><small>{memory.scope === "global" ? "所有项目" : "这个项目"} · {armed === memory.memory_id ? "再点一次删除" : "点按删除"}</small></span>
            </button>
          ))}
        </div>
        {memories && !memories.length ? <p className="m-note">这里还没有记忆。</p> : null}
        {!memories && !error ? <p className="m-note">正在读取…</p> : null}
        {error ? <p className="m-alert" role="alert">{error}</p> : null}
      </Sheet>
    </>
  );
}
