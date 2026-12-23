import { slotScopedName } from "@momo/core/lib/accountSet";
import { getCurrentSlot } from "@/lib/session";

// 업무 화면이 이 기기에 적어 두는 둘 (#8202): 이 공간에서 프로젝트 화면을 봤나, 프로젝트마다 마지막에 쓰던 묶기와 거르기. 계정마다 따로
// 적고, 그 계정을 지우면 함께 지운다(ADR-0227 D5). 기억은 편의라 저장소가 막히면 없는 것으로 친다.

export const projectHintKey = (workspaceId: string, slot = getCurrentSlot()) => slotScopedName(`oort.work.projects.${workspaceId.toLowerCase()}`, slot);
export const projectLooksKey = (slot = getCurrentSlot()) => slotScopedName("oort.work.looks", slot);

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 다음에 다시 묻는다.
  }
}

/** 지난번에 이 공간의 「업무」가 프로젝트 화면이었나. 모르면 null. */
export function readProjectHint(workspaceId: string): boolean | null {
  const value = read(projectHintKey(workspaceId));
  return value === null ? null : value === "1";
}
export const writeProjectHint = (workspaceId: string, has: boolean) => write(projectHintKey(workspaceId), has ? "1" : "0");

function looks(): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(read(projectLooksKey()) ?? "null");
    return saved !== null && typeof saved === "object" && !Array.isArray(saved) ? (saved as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
/** 모르는 값을 거르는 것은 읽는 쪽의 일이다. */
export const readProjectLook = (projectId: string): unknown => looks()[projectId.toLowerCase()];
export const writeProjectLook = (projectId: string, look: unknown) => write(projectLooksKey(), JSON.stringify({ ...looks(), [projectId.toLowerCase()]: look }));

export function forgetProjectMemory(slot: number, workspaceId: string | null): void {
  try {
    window.localStorage.removeItem(projectLooksKey(slot));
    if (workspaceId) window.localStorage.removeItem(projectHintKey(workspaceId, slot));
  } catch {
    // 적어 둔 것이 없다.
  }
}
