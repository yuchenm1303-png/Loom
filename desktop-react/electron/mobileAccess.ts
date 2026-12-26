// What a paired phone may ask this Host to do. Everything else is refused here,
// whatever the gateway forwarded: a phone token must never become a way to read
// the clipboard, change a model key or reach an RPC nobody reviewed for it.
//
// The list grows with the phone's features. Add a method when a mobile screen
// needs it, not before. services/loom_web_gateway/app.py mirrors MOBILE_OPERATIONS.

export const MOBILE_PROTOCOL = 1;

export const MOBILE_OPERATIONS: ReadonlySet<string> = new Set([
  "connect",
  "call",
  "listModels",
  "switchCurrentModel",
  "switchModelProfile",
  "setReasoning",
  "queryModelUsage",
  "readLocalImage",
  "readLocalMedia",
  "readLocalArtifact",
  "stageTempFile",
  "hostUpdateStatus",
]);

export const MOBILE_RPC_METHODS: ReadonlySet<string> = new Set([
  "thread/list",
  "thread/read",
  "thread/start",
  "thread/resume",
  "thread/fork",
  "thread/handoff_status",
  "thread/handoff_retry",
  "thread/rename",
  "thread/archive",
  "thread/delete",
  "thread/context",
  "thread/compact",
  "thread/set_permission_mode",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
  "turn/pause",
  "turn/resume",
  "approval/respond",
  "approvalRules/list",
  "approvalRules/remove",
  "project/list",
  "project/create",
  "project/rename",
  "project/set_instructions",
  // Reading a project's folder and committing what changed; see PROJECT_FILE_ACTIONS.
  "project/files",
  "project/git_diff",
  "project/git_stage",
  "project/git_commit",
  "terminal/run",
  "terminal/detail",
  "terminal/terminate",
  "memory/list",
  "memory/forget",
  // Turning plugins and MCP servers on and off; see allowedParams and forPhone.
  "plugin/list",
  "plugin/manage",
  "mcp/list",
  "mcp/manage",
  "projectRun/list",
  "projectRun/get",
  "projectRun/overview",
  "projectAgent/peek",
  "projectAgent/history",
  "projectRun/prepareWorkspace",
  "projectRun/commitWorkspace",
  "projectRun/pause",
  "projectRun/resume",
  "projectRun/cancel",
  "projectRun/recover",
  "projectRun/steer",
  "projectRun/approval",
  "projectWeave/start",
  "projectWeave/dismiss",
  "projectWeave/goal",
  "projectProgram/attach",
  "tools/catalog",
  "agent/list",
]);

export function mobileInvokeAllowed(operation: string, args: readonly unknown[]): boolean {
  if (!MOBILE_OPERATIONS.has(operation)) return false;
  if (operation !== "call") return true;
  const method = String(args[0] ?? "");
  if (!MOBILE_RPC_METHODS.has(method)) return false;
  return allowedParams(method, (args[1] ?? {}) as Record<string, unknown>);
}

/** Installing, saving a server or handing over a key can run new code or carry a secret: computer only. */
function allowedParams(method: string, params: Record<string, unknown>): boolean {
  if (method === "project/files") return mayReadProjectFile(params);
  const only = (actions: string[]) => actions.includes(String(params.action)) && Object.keys(params).every((key) => key === "name" || key === "action");
  if (method === "plugin/manage") return only(["enable", "disable"]);
  if (method === "mcp/manage") return only(["toggle", "reconnect"]);
  return true;
}

const PHONE_FIELDS: Record<string, [string, string[]]> = {
  "plugin/list": ["plugins", ["name", "description", "enabled", "status", "error", "activeSkills"]],
  "mcp/list": ["servers", ["name", "enabled", "editable", "connected", "tool_count", "error", "plugin"]],
};

/** A server's command line, address and environment can hold keys, so a phone is told only what it draws. */
export function forPhone(method: string, result: unknown): unknown {
  if (method === "plugin/manage" || method === "mcp/manage") return {};
  const shape = Object.hasOwn(PHONE_FIELDS, method) ? PHONE_FIELDS[method] : undefined;
  if (!shape) return result;
  const [list, fields] = shape;
  const rows = ((result as Record<string, unknown> | null)?.[list] ?? []) as Array<Record<string, unknown>>;
  return { [list]: rows.map((row) => Object.fromEntries(fields.filter((key) => key in row).map((key) => [key, row[key]]))) };
}

/** The same method also writes and deletes; a phone only looks. */
const PROJECT_FILE_ACTIONS = new Set(["list", "search", "read"]);
/** Files that are mostly keys stay on the computer: the relay carries what a phone reads. */
const SECRET_FILE = /^(\.env(\..*)?|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|.*\.(pem|key|p12|pfx|jks|keystore))$/i;

function mayReadProjectFile(params: unknown): boolean {
  const { action, path } = (params ?? {}) as { action?: unknown; path?: unknown };
  if (!PROJECT_FILE_ACTIONS.has(String(action ?? ""))) return false;
  if (action !== "read") return true;
  // Windows opens ".env." and ".env::$DATA" as ".env".
  const name = String(path ?? "").split(/[\\/]/).pop()!.replace(/[. ]+$/, "");
  return !name.includes(":") && !SECRET_FILE.test(name);
}
