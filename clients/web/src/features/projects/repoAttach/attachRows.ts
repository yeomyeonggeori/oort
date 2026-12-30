import { splitProposals } from "@momo/core/features/projects/work";
import type { StepsByNumber } from "@momo/core/features/projects/steps";
import type { WorkItem } from "@momo/core/features/workItems/model";
import type { DevTool } from "@momo/core/features/auth/devAccess";
import { uuidEq } from "@momo/core/lib/api";
import { ATTACH_TOOLS, type AttachedList, type AttachEntry, type AttachTool } from "@/lib/tauriRepoAttach";
import { isMine } from "./useRepoAttach";

// 「내 컴퓨터」의 줄 (#8080, ADR-0190 D3-m). 셸의 목록 · 서버의 연결 · 업무의 단계 줄 셋을 한 줄의 말 하나로 맞춘다. 줄은 (폴더, 도구) 하나다.

export const isAttachTool = (tool: DevTool): tool is AttachTool => (ATTACH_TOOLS as readonly DevTool[]).includes(tool);

export interface AttachSpot {
  folder: string;
  tool: AttachTool;
}
export const spotKey = ({ folder, tool }: { folder: string; tool: DevTool }) => `${tool}:${folder}`;

export interface AttachLine {
  key: string;
  folder: string;
  tool: DevTool;
  /** 뗄 연결. 이 화면에서 실패만 한 줄에는 없다. */
  connectionIds: string[];
  /** 셸이 아는 것. `waiting`: 값을 든 채 다시 누르기를 기다린다. `failed`: 이 화면에서 안 붙었고 남은 값이 없다. */
  shell: "on" | "ended" | "changed" | "missing" | "waiting" | "failed";
  /** 「다시」가 넘길 준비. */
  prepared?: string;
  attachedAtMs: number;
}

/** 이 사람이 이 프로젝트에 붙인 줄. 붙인 차례로 서고, 아직 안 붙은 것이 아래에 선다. */
export function attachLines(list: AttachedList, me: { workspaceId: string; memberId: string }, projectId: string, tried: readonly AttachSpot[]): AttachLine[] {
  const lines = new Map<string, AttachLine>();
  for (const row of [...list.rows].sort((a, b) => a.attachedAtMs - b.attachedAtMs)) {
    if (!isMine(me, row) || !uuidEq(row.projectId, projectId)) continue;
    lines.set(spotKey(row), { key: spotKey(row), folder: row.folder, tool: row.tool, connectionIds: [row.connectionId], shell: row.state, attachedAtMs: row.attachedAtMs });
  }
  for (const one of list.waiting) {
    if (!isMine(me, one) || !uuidEq(one.projectId, projectId)) continue;
    const key = spotKey(one);
    const stood = lines.get(key);
    lines.set(key, { key, folder: one.folder, tool: one.tool, connectionIds: [...(stood?.connectionIds ?? []), one.connectionId], shell: "waiting", prepared: one.prepared, attachedAtMs: stood?.attachedAtMs ?? 0 });
  }
  for (const spot of tried) {
    const key = spotKey(spot);
    if (!lines.has(key)) lines.set(key, { key, ...spot, connectionIds: [], shell: "failed", attachedAtMs: 0 });
  }
  return [...lines.values()];
}

export interface HeldWork {
  items: WorkItem[];
  /** 누가 쥐었는지 읽지 못한 업무가 있다. 이 연결의 것일 수 있으니 「비어 있어요」라고 하지 않는다. */
  unread: boolean;
}

/** 그 연결들이 지금 쥔 업무. 쥔 연결의 번호는 그 주인에게만 온다(ADR-0216 D37). */
export function heldBy(connectionIds: readonly string[], work: readonly WorkItem[] | undefined, steps: StepsByNumber, me: string): HeldWork {
  if (work === undefined) return { items: [], unread: true };
  let unread = false;
  const items = splitProposals(work).work.filter((item) => {
    if (item.flow?.held !== true || item.status === "done") return false;
    const open = steps.get(item.number)?.steps.find((step) => step.outcome === "open");
    const by = open?.holderConnectionId;
    if (by) return connectionIds.some((id) => uuidEq(id, by));
    // 아직 못 읽었거나, 번호를 말하지 않는 옛 서버에서 내 것이다.
    if (open === undefined || (open.holderMemberId !== null && uuidEq(open.holderMemberId, me))) unread = true;
    return false;
  });
  return { items, unread };
}

export type AttachSay =
  | { is: "running" }
  | { is: "failed" }
  | { is: "codexOnce" }
  | { is: "nextOpen" }
  | { is: "idle" }
  /** 쓰이고 있는데 무엇을 쥐었는지 읽지 못했다. */
  | { is: "unread" }
  | { is: "work"; first: WorkItem; more: number }
  /** 옛 연결이 쥔 채 남은 업무. */
  | { is: "takeOver"; items: WorkItem[] };

export interface AttachFacts {
  running: boolean;
  shell: AttachLine["shell"];
  /** 서버의 목록에 있나. 모르면 `undefined`. */
  onServer: boolean | undefined;
  tool: DevTool;
  entry: AttachEntry;
  used: boolean;
  held: HeldWork;
  left: readonly WorkItem[];
}

/**
 * 줄의 둘째 글. **붙었다고 짐작하지 않는다**: 쓰인 것을 본 뒤에만 「비어 있어요」이고, 그 전에는 「새로 열면 이어져요」다. 쓰인 것은 앞선 실패를
 * 이긴다(사람이 스스로 넣은 항목으로도 통한다).
 */
export function attachSay({ running, shell, onServer, tool, entry, used, held, left }: AttachFacts): AttachSay {
  if (running) return { is: "running" };
  if (shell !== "on" || onServer === false) return { is: "failed" };
  // 앱이 옮겨져 도구가 없는 자리를 부른다.
  if (entry === "elsewhere") return { is: tool === "codex" ? "codexOnce" : "failed" };
  const [first, ...rest] = held.items;
  if (first !== undefined) return { is: "work", first, more: rest.length };
  if (!used && entry === "none") return { is: tool === "codex" ? "codexOnce" : "failed" };
  if (left.length > 0) return { is: "takeOver", items: [...left] };
  if (used) return { is: held.unread ? "unread" : "idle" };
  return { is: "nextOpen" };
}

/** 그 도구의 사용자 전체 항목. 앱이 넣지 않는 도구는 사람의 것이라 묻지 않는다. */
export const entryOf = (list: AttachedList, tool: DevTool): AttachEntry => (tool === "claude_code" ? list.claude : tool === "codex" ? list.codex : "here");
