/**
 * What was written and not sent, per conversation. Leaving a conversation, or the system ending the app while it is
 * in the background, must not cost the person their words: they are on the phone's storage as they are typed.
 * Attachments live as long as the app does (a File cannot be stored), in the same place under the same key.
 */
import { AttachmentQueue } from "./attachmentQueue";
import type { ProjectRecord, ThreadRecord } from "../types/loom";

const KEPT = 40;
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export class Drafts {
  private texts: Map<string, string>;
  private queues = new Map<string, AttachmentQueue>();
  private readonly name: string;

  constructor(device: string, private upload: (file: File, uploading: () => void) => Promise<string>, private store: Store = window.localStorage) {
    this.name = `loom.mobile.drafts:${device}`;
    let entries: [string, string][] = [];
    try {
      const saved = JSON.parse(store.getItem(this.name) || "[]") as unknown;
      if (Array.isArray(saved)) entries = saved.filter((entry): entry is [string, string] => Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string");
    } catch { /* unreadable: start empty */ }
    this.texts = new Map(entries);
  }

  text(key: string): string { return this.texts.get(key) ?? ""; }

  /** The latest one written is kept longest; an emptied one is gone. */
  write(key: string, text: string): void {
    if (text === this.text(key)) return;
    this.texts.delete(key);
    if (text.trim()) this.texts.set(key, text);
    while (this.texts.size > KEPT) this.texts.delete(this.texts.keys().next().value!);
    try {
      if (this.texts.size) this.store.setItem(this.name, JSON.stringify([...this.texts]));
      else this.store.removeItem(this.name);
    } catch { /* storage full or blocked: the draft still lives in memory */ }
  }

  has(key: string): boolean { return this.texts.has(key) || Boolean(this.queues.get(key)?.snapshot().length); }

  queue(key: string): AttachmentQueue {
    let queue = this.queues.get(key);
    if (!queue) { queue = new AttachmentQueue(this.upload); this.queues.set(key, queue); }
    return queue;
  }

  /** A new conversation got its id: what is attached from here on belongs to it, and the next new one starts empty. */
  settle(from: string, to: string): void {
    if (from === to) return;
    const queue = this.queues.get(from);
    if (queue) { this.queues.delete(from); this.queues.set(to, queue); }
  }

  dispose(): void { for (const queue of this.queues.values()) queue.dispose(); this.queues.clear(); }
}

/** Where a new conversation begins on the computer. No project id: the computer's own default folder. */
export type Place = { workspace?: string; projectId?: string };

/** The project the person last started in; failing that the one they last worked in; null when only they can say. */
export function placeToStart(projects: ProjectRecord[], threads: ThreadRecord[], last: Place | null): Place | null {
  const at = (project: ProjectRecord): Place => ({ workspace: project.root, projectId: project.id });
  if (last) {
    if (!last.projectId) return {};
    const project = projects.find((item) => item.id === last.projectId);
    if (project) return at(project);
  }
  for (const thread of threads) {
    const project = thread.projectId ? projects.find((item) => item.id === thread.projectId) : undefined;
    if (project) return at(project);
  }
  return projects.length === 1 ? at(projects[0]) : null;
}

export function readLastPlace(device: string, store: Store = window.localStorage): Place | null {
  try {
    const saved = JSON.parse(store.getItem(`loom.mobile.place:${device}`) || "null") as { projectId?: unknown } | null;
    return saved && typeof saved === "object" ? { projectId: typeof saved.projectId === "string" ? saved.projectId : undefined } : null;
  } catch { return null; }
}

export function writeLastPlace(device: string, place: Place, store: Store = window.localStorage): void {
  try { store.setItem(`loom.mobile.place:${device}`, JSON.stringify({ projectId: place.projectId || undefined })); } catch { /* only a convenience */ }
}
