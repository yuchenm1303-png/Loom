import { useCallback, useState } from "react";

/** The one surface docked on the right. Being a single value, opening one is closing whichever was there. */
export type DockSurface =
  | { kind: "review" }
  | { kind: "agents" }
  | { kind: "browser" }
  | { kind: "artifact"; path: string; workspace: string }
  | { kind: "project"; projectId: string };

/** The one palette hanging from the right edge, over the conversation rather than beside it. */
export type DockPalette = "background" | "tasks" | "runs";

type DockKind = DockSurface["kind"];

/**
 * Right-hand surfaces and palettes. Each setter opens or closes only its own: closing something that is not there
 * does nothing, so a caller never has to close the others first. Every function returned is stable.
 */
export function useDockPanels() {
  const [surface, setSurface] = useState<DockSurface | null>(null);
  const [palette, setPalette] = useState<DockPalette | null>(null);

  const closeKind = useCallback((kind: DockKind) => setSurface((current) => current?.kind === kind ? null : current), []);
  const setReviewOpen = useCallback((open: boolean) => open ? setSurface({ kind: "review" }) : closeKind("review"), [closeKind]);
  const setAgentsOpen = useCallback((open: boolean) => open ? setSurface({ kind: "agents" }) : closeKind("agents"), [closeKind]);
  const setBrowserOpen = useCallback((open: boolean) => open ? setSurface({ kind: "browser" }) : closeKind("browser"), [closeKind]);
  const setArtifactPreview = useCallback((preview: { path: string; workspace: string } | null) =>
    preview ? setSurface({ kind: "artifact", ...preview }) : closeKind("artifact"), [closeKind]);
  const setSelectedProjectId = useCallback((projectId: string) =>
    projectId ? setSurface({ kind: "project", projectId }) : closeKind("project"), [closeKind]);
  const closeSurface = useCallback(() => setSurface(null), []);

  const setBackgroundTasksOpen = useCallback((open: boolean) => setPalette((current) => open ? "background" : current === "background" ? null : current), []);
  const setTaskPlanOpen = useCallback((open: boolean) => setPalette((current) => open ? "tasks" : current === "tasks" ? null : current), []);
  const setRunsOpen = useCallback((open: boolean) => setPalette((current) => open ? "runs" : current === "runs" ? null : current), []);

  return {
    reviewOpen: surface?.kind === "review",
    agentsOpen: surface?.kind === "agents",
    browserOpen: surface?.kind === "browser",
    // The same object for as long as the same preview is shown.
    artifactPreview: surface?.kind === "artifact" ? surface : null,
    selectedProjectId: surface?.kind === "project" ? surface.projectId : "",
    backgroundTasksOpen: palette === "background",
    taskPlanOpen: palette === "tasks",
    runsOpen: palette === "runs",
    setReviewOpen,
    setAgentsOpen,
    setBrowserOpen,
    setArtifactPreview,
    setSelectedProjectId,
    closeSurface,
    setBackgroundTasksOpen,
    setTaskPlanOpen,
    setRunsOpen,
  };
}
