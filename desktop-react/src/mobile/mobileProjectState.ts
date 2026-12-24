import type { ProjectRecord, ThreadRecord } from "../types/loom";
import type { ProjectOverview } from "../components/projectOverview";
import { budgetValues } from "../components/projectRuns";

const normalize = (value: string) =>
  value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
export function inProject(
  thread: ThreadRecord,
  project: ProjectRecord,
): boolean {
  return thread.projectId
    ? thread.projectId === project.id
    : normalize(thread.workspace || "") === normalize(project.root);
}
export function searchThreads(
  threads: ThreadRecord[],
  search: string,
  project?: ProjectRecord,
) {
  const query = search.trim().toLocaleLowerCase();
  return threads.filter(
    (thread) =>
      (!project || inProject(thread, project)) &&
      (!query ||
        `${thread.title}\n${thread.workspace}`
          .toLocaleLowerCase()
          .includes(query)),
  );
}
/** How a conversation that is not working ended, when that is worth saying; a plain finish says nothing. */
export function threadOutcome(thread: Pick<ThreadRecord, "status">): { text: string; bad: boolean } | null {
  if (thread.status === "failed") return { text: "未能完成", bad: true };
  if (thread.status === "limit_reached") return { text: "用量到上限", bad: true };
  if (thread.status === "cancelled" || thread.status === "interrupted") return { text: "已停止", bad: false };
  return null;
}
/** Large counts the way people say them: 1,000,000 reads as 100 万. */
export function readableCount(value: unknown): string {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return "";
  const trim = (n: number) => String(Math.round(n * 10) / 10);
  if (number >= 1e8) return `${trim(number / 1e8)} 亿`;
  if (number >= 1e4) return `${trim(number / 1e4)} 万`;
  return number.toLocaleString();
}
/** The desktop's lines spell counts as 830K and 1.2M; on the phone every count reads one way. */
export function readableUnits(text: string): string {
  return text.replace(/(?<![\w.])(\d+(?:\.\d+)?)([KM])(?!\w)/g, (_, digits: string, unit: string) =>
    readableCount(Number(digits) * (unit === "M" ? 1e6 : 1e3)) || "0");
}
export type BuildSettings = {
  tokens: string;
  episodes: string;
  workers: string;
  milestones: string;
  fullAccess: boolean;
};
function mobileBudgetValues(tokens: string, episodes: string) {
  try {
    return budgetValues(tokens, episodes);
  } catch {
    throw new Error(
      "token 预算须为 1–1000000000 的整数，执行轮次须为 1–10000 的整数",
    );
  }
}
export function buildStartParams(
  threadId: string,
  overview: ProjectOverview,
  settings: BuildSettings,
  attachments: string[],
) {
  if (!overview.proposal) throw new Error("方案已更新，请刷新后重试");
  if (overview.workspace?.status && overview.workspace.status !== "ready")
    throw new Error("请先准备好项目仓库");
  if (overview.workspace?.changeCount)
    throw new Error("请先检查并提交工作区改动，再启动建造");
  const maxWorkers = Number(settings.workers),
    maxMilestones = Number(settings.milestones);
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 8)
    throw new Error("并发 Agent 数必须为 1–8");
  if (
    !Number.isInteger(maxMilestones) ||
    maxMilestones < 1 ||
    maxMilestones > 50
  )
    throw new Error("阶段上限必须为 1–50");
  return {
    threadId,
    proposalId: overview.proposal.id,
    operationId: `weave:${overview.proposal.id}`,
    ...mobileBudgetValues(settings.tokens, settings.episodes),
    maxWorkers,
    maxMilestones,
    attachments,
    permissionMode: settings.fullAccess ? "full-access" : "workspace",
  };
}
export function resumeBudgetParams(
  overview: ProjectOverview,
  tokens: string,
  episodes: string,
) {
  if (!overview.run) throw new Error("建造任务尚未就绪");
  const target = overview.integration || overview.run;
  const values = mobileBudgetValues(tokens, episodes);
  if (
    values.tokenBudget <= target.tokensUsed ||
    values.maxEpisodes <= target.episodesUsed
  )
    throw new Error("总上限必须大于当前累计用量");
  return Object.fromEntries(
    Object.entries(values).filter(
      ([key, value]) => value !== target[key as keyof typeof values],
    ),
  );
}
