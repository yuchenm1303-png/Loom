import { useCallback, useEffect, useState } from "react";
import { ChevronRight, Folder, FolderOpen, GitBranch, Terminal } from "../components/icons";
import type { ProjectRecord } from "../types/loom";
import { confirmBiometric } from "./mobileBridge";
import { Sheet } from "./Sheet";

type Entry = { path: string; name: string; type: "directory" | "file" | "symlink" };
type Changes = { git: { isRepo?: boolean; branch?: string }; diff: string; changedFiles: Array<{ path: string; status: string }>; truncated: boolean; error: string };

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const call = <T,>(method: string, params: Record<string, unknown>) => window.loom.call<T>(method, params);
/** A phone draws a few thousand lines of text at once without trouble, and not many more. */
const SHOWN = 60_000;

function Files({ project, online }: { project: ProjectRecord; online: boolean }) {
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [file, setFile] = useState<{ path: string; text: string } | null>(null);
  const [error, setError] = useState("");
  const close = useCallback(() => { setOpen(false); setFile(null); setPath(""); }, []);
  useEffect(() => {
    if (!open || !online) return;
    let live = true;
    setEntries(null); setError("");
    call<{ entries: Entry[] }>("project/files", { projectId: project.id, action: "list", path })
      .then((result) => { if (live) setEntries(result.entries); })
      .catch((cause) => { if (live) setError(message(cause)); });
    return () => { live = false; };
  }, [open, online, path, project.id]);
  const read = async (target: string) => {
    setError("");
    try {
      const result = await call<{ text: string | null; reason?: string }>("project/files", { projectId: project.id, action: "read", path: target });
      if (result.text === null) setError(result.reason === "Binary preview is not editable" ? "这是二进制文件，手机上不显示。" : "这个文件太大或不是文本，请在电脑上打开。");
      else setFile({ path: target, text: result.text });
    } catch (cause) { setError(message(cause)); }
  };
  const up = () => { if (file) setFile(null); else setPath(path.split("/").slice(0, -1).join("/")); };
  return (
    <>
      <button type="button" className="m-row" disabled={!online} onClick={() => setOpen(true)}>
        <span className="m-row-icon" aria-hidden="true"><FolderOpen size={20} strokeWidth={1.75} /></span>
        <span className="m-row-text"><strong>项目文件</strong><small>只读浏览</small></span>
        <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
      </button>
      <Sheet tall open={open} label="项目文件" title={project.name} onClose={close}>
        <p className="m-path">{file?.path ?? (path || "/")}</p>
        {file || path ? <button type="button" className="m-button" onClick={up}>返回上一层</button> : null}
        {file ? <pre className="m-code">{file.text.length > SHOWN ? `${file.text.slice(0, SHOWN)}\n…（其余部分请在电脑上看）` : file.text || "（空文件）"}</pre> : (
          <div className="m-rows">
            {entries?.map((entry) => (
              <button type="button" className="m-row" key={entry.path} disabled={entry.type === "symlink"} onClick={() => (entry.type === "directory" ? setPath(entry.path) : void read(entry.path))}>
                {entry.type === "directory" ? <span className="m-row-icon" aria-hidden="true"><Folder size={18} strokeWidth={1.75} /></span> : null}
                <span className="m-row-text"><strong>{entry.name}</strong></span>
                {entry.type === "directory" ? <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} /> : null}
              </button>
            ))}
          </div>
        )}
        {!file && entries && !entries.length ? <p className="m-note">这个文件夹是空的。</p> : null}
        {!entries && !error ? <p className="m-note">正在读取…</p> : null}
        {error ? <p className="m-alert" role="alert">{error}</p> : null}
      </Sheet>
    </>
  );
}

function ChangesAndCommit({ project, online }: { project: ProjectRecord; online: boolean }) {
  const [open, setOpen] = useState(false);
  const [changes, setChanges] = useState<Changes | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState("");
  const [error, setError] = useState("");
  const close = useCallback(() => setOpen(false), []);
  const read = useCallback(async () => {
    try { setChanges(await call<Changes>("project/git_diff", { projectId: project.id })); setError(""); }
    catch (cause) { setError(message(cause)); }
  }, [project.id]);
  useEffect(() => { if (open && online) { setDone(""); void read(); } }, [open, online, read]);
  const commit = async () => {
    if (busy || !(await confirmBiometric("提交项目改动"))) return;
    setBusy(true); setError("");
    try {
      await call("project/git_stage", { projectId: project.id });
      await call("project/git_commit", { projectId: project.id, message: text.trim() });
      setText(""); setDone("已提交到本地仓库，没有推送。");
      await read();
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  };
  const count = changes?.changedFiles.length ?? 0;
  return (
    <>
      <button type="button" className="m-row" disabled={!online} onClick={() => setOpen(true)}>
        <span className="m-row-icon" aria-hidden="true"><GitBranch size={20} strokeWidth={1.75} /></span>
        <span className="m-row-text"><strong>改动与提交</strong><small>查看未提交的改动</small></span>
        <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
      </button>
      <Sheet tall open={open} label="改动与提交" title={changes?.git.branch || "改动"} onClose={close}>
        {changes?.error ? <p className="m-note">{changes.git.isRepo === false ? "这个项目不是 Git 仓库。" : changes.error}</p> : null}
        {changes && !changes.error && !count ? <p className="m-note">没有未提交的改动。</p> : null}
        {count ? <>
          <h2 className="m-sheet-title">{count} 个文件</h2>
          <p className="m-path m-prewrap">{changes!.changedFiles.map((file) => `${file.status.trim() || "M"}  ${file.path}`).join("\n")}</p>
          {changes!.diff ? <pre className="m-code">{changes!.diff.slice(0, SHOWN)}</pre> : null}
          {changes!.truncated || changes!.diff.length > SHOWN ? <p className="m-note">改动太多，只显示了一部分。</p> : null}
          <label className="m-field">提交说明<input value={text} maxLength={500} disabled={busy} onChange={(event) => setText(event.target.value)} /></label>
          <button type="button" className="m-button is-primary is-block" disabled={!online || busy || !text.trim()} onClick={() => void commit()}>{busy ? "正在提交…" : `提交全部 ${count} 个文件`}</button>
        </> : null}
        {done ? <p className="m-note" role="status">{done}</p> : null}
        {!changes && !error ? <p className="m-note">正在读取…</p> : null}
        {error ? <p className="m-alert" role="alert">{error}</p> : null}
      </Sheet>
    </>
  );
}

type Run = { processId: string; running: boolean; returnCode: number | null; stdout: string; stderr: string; failure?: string | null };

/** One command in the project's folder, under the same permissions a conversation there has. */
function Command({ project, online }: { project: ProjectRecord; online: boolean }) {
  const [open, setOpen] = useState(false);
  const [command, setCommand] = useState("");
  const [run, setRun] = useState<Run | null>(null);
  const [error, setError] = useState("");
  const close = useCallback(() => setOpen(false), []);
  const process = run?.processId;
  const running = Boolean(run?.running);
  useEffect(() => {
    if (!open || !online || !running) return;
    const timer = window.setInterval(() => {
      call<Run>("terminal/detail", { workspace: project.root, processId: process }).then(setRun).catch((cause) => setError(message(cause)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, online, running, process, project.root]);
  const start = async () => {
    if (!(await confirmBiometric("在电脑上运行命令"))) return;
    setError("");
    try { setRun(await call<Run>("terminal/run", { workspace: project.root, command: command.trim() })); }
    catch (cause) { setError(message(cause)); }
  };
  const stop = () => void call<Run>("terminal/terminate", { workspace: project.root, processId: process }).then(setRun).catch((cause) => setError(message(cause)));
  const output = run ? `${run.stdout}${run.stderr ? `\n${run.stderr}` : ""}`.slice(-SHOWN) : "";
  return (
    <>
      <button type="button" className="m-row" disabled={!online} onClick={() => setOpen(true)}>
        <span className="m-row-icon" aria-hidden="true"><Terminal size={20} strokeWidth={1.75} /></span>
        <span className="m-row-text"><strong>运行命令</strong><small>在电脑上的项目文件夹里</small></span>
        <ChevronRight className="m-chevron" size={18} strokeWidth={1.75} />
      </button>
      <Sheet tall open={open} label="运行命令" title={project.name} onClose={close}>
        <label className="m-field">命令<input value={command} autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={running} onChange={(event) => setCommand(event.target.value)} /></label>
        {running
          ? <button type="button" className="m-button is-danger is-block" disabled={!online} onClick={stop}>停止</button>
          : <button type="button" className="m-button is-primary is-block" disabled={!online || !command.trim()} onClick={() => void start()}>运行</button>}
        {run ? <>
          <p className="m-note" role="status">{running ? "正在运行…" : run.failure || `已结束，退出码 ${run.returnCode ?? "未知"}`}</p>
          {output ? <pre className="m-code">{output}</pre> : null}
        </> : null}
        {error ? <p className="m-alert" role="alert">{error}</p> : null}
      </Sheet>
    </>
  );
}

/** A project's folder, read from the computer: look through it, see what changed, commit, and run a command. */
export function ProjectCode({ project, online }: { project: ProjectRecord; online: boolean }) {
  return (
    <div className="m-rows">
      <Files project={project} online={online} />
      <ChangesAndCommit project={project} online={online} />
      <Command project={project} online={online} />
    </div>
  );
}
