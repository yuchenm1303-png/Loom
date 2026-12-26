import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";

export interface LoomNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface SoftwareUpdateState {
  enabled: boolean;
  phase: "disabled" | "idle" | "checking" | "available" | "downloading" | "downloaded" | "up-to-date" | "error";
  currentVersion: string;
  availableVersion?: string;
  releaseName?: string | null;
  releaseDate?: string;
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  checkedAt?: string;
  error?: string;
}

const FRAME_BATCH_MS = 16;
const BATCHED_ITEM_METHODS = new Set(["item/started", "item/delta", "item/completed"]);

function mergeDeltaParams(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const next = { ...(previous ?? {}) };
  for (const [key, value] of Object.entries(incoming ?? {})) {
    if (["text", "reasoning", "stdout", "stderr"].includes(key) && typeof value === "string") {
      next[key] = `${String(next[key] ?? "")}${value}`;
    } else if (key === "arguments" && incoming?.kind === "tool_call_argument" && typeof value === "string") {
      next.arguments = `${typeof next.arguments === "string" ? next.arguments : ""}${value}`;
    } else {
      next[key] = value;
    }
  }
  return next;
}

const api = {
  getUiUpdateStatus: () => ipcRenderer.invoke("loom:ui-update-status") as Promise<{ phase: "waiting" | "updated"; build: number } | null>,
  onUiUpdateStatus: (listener: (status: { phase: "waiting" | "updated"; build: number }) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, status: { phase: "waiting" | "updated"; build: number }) => listener(status);
    ipcRenderer.on("loom:ui-update-status", wrapped);
    return () => ipcRenderer.removeListener("loom:ui-update-status", wrapped);
  },
  openThreadWindow: (threadId: string) => ipcRenderer.invoke("loom:open-thread-window", threadId),
  windowControl: (action: "state" | "minimize" | "maximize" | "close" | "move", point?: { x: number; y: number }) => ipcRenderer.invoke("loom:window-control", action, point),
  connect: () => ipcRenderer.invoke("loom:connect"),
  call: (method: string, params: Record<string, unknown> = {}) => ipcRenderer.invoke("loom:call", method, params),
  disconnect: () => ipcRenderer.invoke("loom:disconnect"),
  setNativeTheme: (source: "system" | "light" | "dark") => ipcRenderer.invoke("loom:set-native-theme", source),
  accountStatus: () => ipcRenderer.invoke("loom:account-status"),
  keepAwake: () => ipcRenderer.invoke("loom:keep-awake"),
  setKeepAwake: (on: boolean) => ipcRenderer.invoke("loom:keep-awake-set", on),
  mobilePairStart: () => ipcRenderer.invoke("loom:mobile-pair-start"),
  mobilePairStatus: (pairId: string) => ipcRenderer.invoke("loom:mobile-pair-status", pairId),
  mobilePairDecide: (pairId: string, approve: boolean) => ipcRenderer.invoke("loom:mobile-pair-decide", pairId, approve),
  mobileDevices: () => ipcRenderer.invoke("loom:mobile-devices"),
  accountDevices: () => ipcRenderer.invoke("loom:account-devices"),
  mobileAppRelease: () => ipcRenderer.invoke("loom:mobile-app-release"),
  accountDeviceForget: (kind: string, id: string) => ipcRenderer.invoke("loom:account-device-forget", kind, id),
  mobileDeviceRevoke: (sessionId: string) => ipcRenderer.invoke("loom:mobile-device-revoke", sessionId),
  accountCapabilities: () => ipcRenderer.invoke("loom:account-capabilities"),
  accountLogin: (email: string, password: string) => ipcRenderer.invoke("loom:account-login", email, password),
  accountRegister: (email: string, password: string) => ipcRenderer.invoke("loom:account-register", email, password),
  accountRegisterStart: (email: string, password: string) => ipcRenderer.invoke("loom:account-register-start", email, password),
  accountVerifyEmail: (challengeId: string, code: string) => ipcRenderer.invoke("loom:account-verify-email", challengeId, code),
  accountResendEmail: (challengeId: string) => ipcRenderer.invoke("loom:account-resend-email", challengeId),
  accountForgotPassword: (email: string) => ipcRenderer.invoke("loom:account-forgot-password", email),
  accountResetPassword: (challengeId: string, code: string, password: string) => ipcRenderer.invoke("loom:account-reset-password", challengeId, code, password),
  accountOAuthExchange: (code: string) => ipcRenderer.invoke("loom:account-oauth-exchange", code),
  accountOAuthStart: (provider: "google" | "github") => ipcRenderer.invoke("loom:account-oauth-start", provider),
  onAccountOAuthResult: (listener: (result: { ok: boolean; error?: { code: string; message: string } }) => void) => {
    const callback = (_event: Electron.IpcRendererEvent, result: { ok: boolean; error?: { code: string; message: string } }) => listener(result);
    ipcRenderer.on("loom:account-oauth-result", callback);
    return () => ipcRenderer.removeListener("loom:account-oauth-result", callback);
  },
  accountUpdateProfile: (displayName: string, avatarDataUrl: string) => ipcRenderer.invoke("loom:account-update-profile", displayName, avatarDataUrl),
  accountLogout: () => ipcRenderer.invoke("loom:account-logout"),
  listModels: (forceRefresh = false) => ipcRenderer.invoke("loom:model-list", Boolean(forceRefresh)),
  setModelProviderKey: (provider: string, apiKey: string) => ipcRenderer.invoke("loom:model-provider-key", provider, apiKey),
  switchModelProfile: (first: string, second?: string) =>
    second === undefined ? ipcRenderer.invoke("loom:model-switch", first) : ipcRenderer.invoke("loom:model-switch", first, second),
  switchCurrentModel: (first: string, second?: string, third?: string) =>
    third === undefined ? ipcRenderer.invoke("loom:model-switch-current", first) : ipcRenderer.invoke("loom:model-switch-current", first, second, third),
  addModel: (first: string | Record<string, unknown>, second?: Record<string, unknown>) =>
    typeof first === "string" ? ipcRenderer.invoke("loom:model-add", first, second) : ipcRenderer.invoke("loom:model-add", first),
  updateModel: (input: Record<string, unknown>) => ipcRenderer.invoke("loom:model-update", input),
  testModel: (selection: string) => ipcRenderer.invoke("loom:model-test", selection),
  discoverModels: (input: { baseUrl: string; apiKey: string }) => ipcRenderer.invoke("loom:model-discover", input),
  queryModelUsage: (selection: string, force = false) => ipcRenderer.invoke("loom:model-usage", selection, force),
  deleteModel: (selection: string) => ipcRenderer.invoke("loom:model-delete", selection),
  setReasoning: (...args: string[]) => ipcRenderer.invoke("loom:reasoning-set", ...args),
  exportComputerLogs: () => ipcRenderer.invoke("loom:export-computer-logs"),
  exportBrowserLogs: () => ipcRenderer.invoke("loom:export-browser-logs"),
  setupBrowserExtension: (browser: "edge" | "chrome" = "edge", extensionConnected = false) => ipcRenderer.invoke("loom:setup-browser-extension", browser, extensionConnected),
  embeddedBrowser: (command: { action: string; [key: string]: unknown }) => ipcRenderer.invoke("loom:embedded-browser", command),
  onEmbeddedBrowserChange: (listener: (state: { tabs: Array<{ id: string; url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean; error?: string }>; activeId: string | null }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: { tabs: Array<{ id: string; url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean; error?: string }>; activeId: string | null }) => listener(state);
    ipcRenderer.on("loom:embedded-browser-state", handler);
    return () => ipcRenderer.removeListener("loom:embedded-browser-state", handler);
  },
  onEmbeddedBrowserReveal: (listener: (target: { tabId: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, target: { tabId: string }) => listener(target);
    ipcRenderer.on("loom:embedded-browser-reveal", handler);
    return () => ipcRenderer.removeListener("loom:embedded-browser-reveal", handler);
  },
  onEmbeddedBrowserFind: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("loom:embedded-browser-find", handler);
    return () => ipcRenderer.removeListener("loom:embedded-browser-find", handler);
  },
  onEmbeddedBrowserFocusAddress: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("loom:embedded-browser-focus-address", handler);
    return () => ipcRenderer.removeListener("loom:embedded-browser-focus-address", handler);
  },
  revealPath: (targetPath: string) => ipcRenderer.invoke("loom:reveal-path", targetPath),
  copyImageSource: (source: string) => ipcRenderer.invoke("loom:copy-image-source", source),
  readClipboardText: () => ipcRenderer.invoke("loom:clipboard-read-text"),
  writeClipboardText: (value: string) => ipcRenderer.invoke("loom:clipboard-write-text", value),
  openExternal: (url: string) => ipcRenderer.invoke("loom:open-external", url),
  openLocalArtifact: (targetPath: string, workspaceRoot: string) =>
    ipcRenderer.invoke("loom:open-local-artifact", targetPath, workspaceRoot),
  localArtifactPreviewUrl: (targetPath: string, workspaceRoot: string) =>
    ipcRenderer.invoke("loom:local-artifact-preview-url", targetPath, workspaceRoot),
  readLocalImage: (targetPath: string, workspaceRoot: string) =>
    ipcRenderer.invoke("loom:read-local-image", targetPath, workspaceRoot),
  readLocalMedia: (targetPath: string, workspaceRoot: string) =>
    ipcRenderer.invoke("loom:read-local-media", targetPath, workspaceRoot),
  pickDirectory: () => ipcRenderer.invoke("loom:pick-directory"),
  pickFiles: () => ipcRenderer.invoke("loom:pick-files"),
  setUpdatePreferences: (patch: { automaticUpdates?: boolean; silentUpdates?: boolean; autoRestartAfterUpdate?: boolean }) => ipcRenderer.invoke("loom:update-preferences", patch),
  getUpdateStatus: () => ipcRenderer.invoke("loom:update-status") as Promise<SoftwareUpdateState>,
  checkForUpdates: () => {
    void ipcRenderer.invoke("loom:ui-update-check").catch(() => undefined);
    return ipcRenderer.invoke("loom:update-check") as Promise<SoftwareUpdateState>;
  },
  installUpdate: () => ipcRenderer.invoke("loom:update-install") as Promise<{ accepted: boolean; state: SoftwareUpdateState }>,
  onUpdateStatus: (listener: (payload: SoftwareUpdateState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: SoftwareUpdateState) => listener(payload);
    ipcRenderer.on("loom:update-status-changed", wrapped);
    return () => ipcRenderer.removeListener("loom:update-status-changed", wrapped);
  },
  setZoomFactor: (factor: number) => {
    const numeric = Number(factor);
    const safe = Number.isFinite(numeric) ? Math.min(1.3, Math.max(0.9, numeric)) : 1;
    webFrame.setZoomFactor(safe);
    return safe;
  },
  filePathFor: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  stageTempFile: (name: string, bytes: Uint8Array) =>
    ipcRenderer.invoke("loom:stage-temp-file", name, bytes),
  onNotification: (listener: (payload: LoomNotification) => void) => {
    let queue: LoomNotification[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;

    const flush = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!queue.length) return;
      const pending = queue;
      queue = [];
      for (const payload of pending) listener(payload);
    };

    const schedule = () => {
      if (timer !== null) return;
      timer = setTimeout(flush, FRAME_BATCH_MS);
    };

    const wrapped = (_event: Electron.IpcRendererEvent, payload: LoomNotification) => {
      if (!BATCHED_ITEM_METHODS.has(payload.method)) {
        flush();
        listener(payload);
        return;
      }

      if (payload.method === "item/delta") {
        const itemId = String(payload.params?.itemId ?? "");
        const last = queue[queue.length - 1];
        if (
          last?.method === "item/delta"
          && String(last.params?.itemId ?? "") === itemId
        ) {
          // IPC delivers the same payload object to every subscription. Never
          // mutate it: another subscriber may have queued that object too.
          queue[queue.length - 1] = {
            ...last,
            params: {
              ...(last.params ?? {}),
              ...(payload.params ?? {}),
              delta: mergeDeltaParams(
                last.params?.delta as Record<string, unknown> | undefined,
                payload.params?.delta as Record<string, unknown> | undefined,
              ),
            },
          };
          schedule();
          return;
        }
      }

      queue.push(payload);
      schedule();
    };

    ipcRenderer.on("loom:notification", wrapped);
    return () => {
      ipcRenderer.removeListener("loom:notification", wrapped);
      if (timer !== null) clearTimeout(timer);
      timer = null;
      queue = [];
    };
  },
};

contextBridge.exposeInMainWorld("loom", api);
window.addEventListener("loom:renderer-healthy", () => ipcRenderer.send("loom:renderer-healthy"));
let lastInteraction = Date.now();
let composing = false;
for (const type of ["input", "keydown", "pointerdown", "drop", "wheel"]) window.addEventListener(type, () => { lastInteraction = Date.now(); }, true);
window.addEventListener("compositionstart", () => { composing = true; }, true);
window.addEventListener("compositionend", () => { composing = false; lastInteraction = Date.now(); }, true);
ipcRenderer.on("loom:ui-update-prepare", (_event, token: unknown) => {
  if (typeof token !== "string") return;
  const dirtyText = [...document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>("textarea,input")]
    .some(input => !input.readOnly && !input.disabled && !["button", "submit", "checkbox", "radio", "range", "hidden"].includes(input.type) && Boolean(input.value));
  const blocked = document.querySelector('[data-loom-update-blocked="true"], [role="dialog"], dialog[open]')
    || [...document.querySelectorAll<HTMLElement>('[contenteditable="true"]')].some(element => element.textContent?.trim());
  const safe = !dirtyText && !blocked && !composing && Date.now() - lastInteraction >= 15_000;
  if (safe) window.dispatchEvent(new Event("loom:ui-update-save"));
  ipcRenderer.send("loom:ui-update-prepared", token, safe);
});
