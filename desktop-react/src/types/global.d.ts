import type { LoomAccountResult, LoomAuthCapabilitiesResult, LoomAuthChallengeResult } from "./account";

export interface LoomNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface DiagnosticLogExportResult {
  ok: boolean;
  cancelled?: boolean;
  kind?: "computer" | "browser" | string;
  archivePath?: string;
  logDir?: string;
  python?: string;
  fileCount?: number;
  sizeBytes?: number;
}

export type ComputerLogExportResult = DiagnosticLogExportResult;
export type BrowserLogExportResult = DiagnosticLogExportResult;

export interface LoomBridge {
  getUiUpdateStatus?(): Promise<{ phase: "waiting" | "updated"; build: number } | null>;
  onUiUpdateStatus?(listener: (status: { phase: "waiting" | "updated"; build: number }) => void): () => void;
  /** Open/focus a separate trusted Loom conversation window; the Host keeps running when it closes. */
  openThreadWindow?(threadId: string): Promise<boolean>;
  windowControl?(action: "state" | "minimize" | "maximize" | "close" | "move", point?: { x: number; y: number }): Promise<{ maximized: boolean; x: number; y: number; width: number; height: number } | null>;
  connect(): Promise<unknown>;
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  disconnect(): Promise<void>;
  /** Keep Electron native controls in sync with Loom theme. */
  setNativeTheme(source: "system" | "light" | "dark"): Promise<"light" | "dark">;
  /** Account calls resolve with a result union instead of rejecting, so the
      service's error code reaches the renderer intact. */
  accountStatus(): Promise<LoomAccountResult>;
  /** Desktop only: the phone pairing flow in Settings. */
  mobilePairStart?(): Promise<{ pairId: string; expiresIn: number; code: string }>;
  mobilePairStatus?(pairId: string): Promise<{ state: string; phoneName: string; confirmCode: string }>;
  mobilePairDecide?(pairId: string, approve: boolean): Promise<unknown>;
  mobileDevices?(): Promise<{ devices: Array<{ id: string; name: string; created_at: number; last_used_at: number }> }>;
  mobileDeviceRevoke?(sessionId: string): Promise<unknown>;
  accountDevices?(): Promise<import("./loom").AccountDevices>;
  /** Whether the computer stays out of sleep so the phone can reach it. */
  keepAwake?(): Promise<boolean>;
  setKeepAwake?(on: boolean): Promise<boolean>;
  /** The published phone app; null when there is none yet. */
  mobileAppRelease?(): Promise<{ versionName: string; size: number; url: string } | null>;
  accountDeviceForget?(kind: "phone" | "computer", id: string): Promise<unknown>;
  accountCapabilities(): Promise<LoomAuthCapabilitiesResult>;
  accountLogin(email: string, password: string, turnstileToken?: string): Promise<LoomAccountResult>;
  accountRegister(email: string, password: string, turnstileToken?: string): Promise<LoomAccountResult>;
  accountRegisterStart(email: string, password: string, turnstileToken?: string): Promise<LoomAuthChallengeResult>;
  accountVerifyEmail(challengeId: string, code: string): Promise<LoomAccountResult>;
  accountResendEmail(challengeId: string): Promise<LoomAuthChallengeResult>;
  accountForgotPassword(email: string, turnstileToken?: string): Promise<LoomAuthChallengeResult>;
  accountResetPassword(challengeId: string, code: string, password: string): Promise<LoomAccountResult>;
  accountOAuthExchange(code: string): Promise<LoomAccountResult>;
  accountOAuthStart(provider: "google" | "github"): Promise<{ ok: true } | { ok: false; error: LoomAccountError }>;
  onAccountOAuthResult(listener: (result: { ok: boolean; error?: LoomAccountError }) => void): () => void;
  accountUpdateProfile(displayName: string, avatarDataUrl: string): Promise<LoomAccountResult>;
  accountLogout(): Promise<LoomAccountResult>;
  listModels<T = unknown>(forceRefresh?: boolean): Promise<T>;
  setModelProviderKey<T = unknown>(provider: string, apiKey: string): Promise<T>;
  switchModelProfile<T = unknown>(selection: string): Promise<T>;
  switchModelProfile<T = unknown>(threadId: string, selection: string): Promise<T>;
  switchCurrentModel<T = unknown>(model: string): Promise<T>;
  switchCurrentModel<T = unknown>(threadId: string, selection: string, model: string): Promise<T>;
  addModel<T = unknown>(input: Record<string, unknown>): Promise<T>;
  addModel<T = unknown>(threadId: string, input: Record<string, unknown>): Promise<T>;
  updateModel<T = unknown>(input: Record<string, unknown>): Promise<T>;
  testModel<T = unknown>(selection: string): Promise<T>;
  discoverModels(input: { baseUrl: string; apiKey: string }): Promise<{ models: string[]; latencyMs: number }>;
  queryModelUsage?(selection: string, force?: boolean): Promise<import("./modelUsage").ModelUsage>;
  deleteModel<T = unknown>(selection: string): Promise<T>;
  setReasoning<T = unknown>(kind: string, value: string): Promise<T>;
  setReasoning<T = unknown>(threadId: string, selection: string, model: string, kind: string, value: string): Promise<T>;
  /** Create a zip archive containing local Computer Use diagnostics and traces. */
  exportComputerLogs(): Promise<ComputerLogExportResult>;
  /** Create a zip archive containing local Browser Use diagnostics and bridge traces. */
  exportBrowserLogs(): Promise<BrowserLogExportResult>;
  setupBrowserExtension(browser?: "edge" | "chrome", extensionConnected?: boolean): Promise<{ ok: boolean; desiredVersion: string; manualInstallRequired: boolean; automaticUpdateRequested: boolean; extensionPath: string; pathCopied: boolean; folderOpened: boolean; folderError?: string; managementUrl: string; openError?: string }>;
  /** Sandboxed native webContents; available only in the Electron desktop UI. */
  embeddedBrowser?(command: import("../components/BrowserWorkspace").EmbeddedBrowserCommand): Promise<import("../components/BrowserWorkspace").EmbeddedBrowserState>;
  onEmbeddedBrowserChange?(listener: (state: import("../components/BrowserWorkspace").EmbeddedBrowserState) => void): () => void;
  onEmbeddedBrowserFind?(listener: () => void): () => void;
  onEmbeddedBrowserFocusAddress?(listener: () => void): () => void;
  /** An AI task opened its own tab in Loom Browser; show the browser panel. */
  onEmbeddedBrowserReveal?(listener: (target: { tabId: string }) => void): () => void;
  /** Open a folder or reveal a file in the native file manager. */
  revealPath(targetPath: string): Promise<boolean>;
  /** Copy an image source to the native OS clipboard. */
  copyImageSource(source: string): Promise<boolean>;
  /** Read plain text from the native OS clipboard. */
  readClipboardText(): Promise<string>;
  /** Write plain text to the native OS clipboard. */
  writeClipboardText(value: string): Promise<boolean>;
  /** Open a safe http(s) or mailto URL with the system handler. */
  openExternal(url: string): Promise<boolean>;
  /** Preview or open a workspace-confined local artifact without navigating the Loom shell. */
  openLocalArtifact(targetPath: string, workspaceRoot: string): Promise<boolean>;
  /** Return a sandbox-safe internal URL for rendering a workspace artifact in Loom. */
  localArtifactPreviewUrl(targetPath: string, workspaceRoot: string): Promise<string>;
  /** Read a workspace-confined local image for safe in-app preview. */
  readLocalImage(targetPath: string, workspaceRoot: string): Promise<{
    dataUrl: string;
    path: string;
    name: string;
    size: number;
    mimeType: string;
  }>;
  /** Read a workspace-confined audio/video file on demand for in-app playback. */
  readLocalMedia(targetPath: string, workspaceRoot: string): Promise<{
    dataUrl: string;
    path: string;
    name: string;
    size: number;
    mimeType: string;
  }>;
  /** Native folder picker. Resolves to "" when the user cancels. */
  pickDirectory(): Promise<string>;
  /** Native file picker. Resolves to [] when the user cancels. */
  pickFiles(): Promise<string[]>;
  /** Apply Chromium's native page zoom and return the clamped factor. */
  setZoomFactor(factor: number): number;
  /** Absolute path of a dropped/picked File, or "" when unavailable. */
  filePathFor(file: File): string;
  /** Write bytes to a temp file and return its path. */
  stageTempFile(name: string, bytes: Uint8Array): Promise<string>;
  onNotification(listener: (payload: LoomNotification) => void): () => void;
}

declare global {
  interface Window {
    loom: LoomBridge;
  }
}

export {};
