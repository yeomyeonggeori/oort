import type { RunningPane } from "@momo/core/features/projects/panes";

export type { PaneTool, PaneActivity, RunningPane } from "@momo/core/features/projects/panes";

// Browser stub. Tests substitute this module at the boundary, never through a window global.
const empty: readonly RunningPane[] = [];
export function useLocalPanes(): readonly RunningPane[] { return empty; }
export function openLocalPane(id: string): void { void id; }
export function renameLocalPane(id: string, label: string): void { void id; void label; }
export function placeLocalPane(id: string, projectId: string | null): void { void id; void projectId; }
export async function endLocalPane(id: string): Promise<"ended" | "running"> { void id; return "running"; }
