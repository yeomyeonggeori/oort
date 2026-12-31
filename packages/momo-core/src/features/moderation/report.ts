import { isGroupDm } from "../workspace/directory";
import type { PlainMessageKey, MessageRef } from "../../i18n/keys";
import { ApiError, authedRequest, type Channel, type RosterMember } from "../../lib/api";
import { bool, record, str, WireShapeError } from "../../lib/wire";
import { moderationPath } from "./mine";

// =============================================================================
// 신고하기 (ADR-0241 D1 · D2 · D11 · 6절). 신고 창이 열릴 때만 받는 묶음이다: 가리기(`hidden.ts` · `mine.ts`)는 여기를 부르지 않는다.
// =============================================================================

export type ReportTargetKind = "message" | "member";

export interface ReportTarget {
  kind: ReportTargetKind;
  id: string;
}

export const REPORT_REASONS = ["harassment", "sexual", "spam", "violence", "privacy", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_REASON_KEYS = {
  harassment: "moderation.reason.harassment",
  sexual: "moderation.reason.sexual",
  spam: "moderation.reason.spam",
  violence: "moderation.reason.violence",
  privacy: "moderation.reason.privacy",
  other: "moderation.reason.other",
} as const satisfies Record<ReportReason, PlainMessageKey>;

/** 한 줄의 길이. 서버의 상한과 같다. */
export const REPORT_NOTE_MAX = 500;

/** 이름을 가리는 신고인지 미리 묻는다. 아무것도 적지 않는다. */
export async function checkReport(workspaceId: string, target: ReportTarget): Promise<{ nameHidden: boolean }> {
  const res = await authedRequest(moderationPath(workspaceId, "reports/check"), {
    method: "POST",
    body: JSON.stringify({ target }),
  });
  const nameHidden = bool(record(res.json<unknown>()), "nameHidden");
  if (nameHidden === undefined) throw new WireShapeError();
  return { nameHidden };
}

export interface ReportOutcome {
  /** 거짓이면 볼 사람이 없었다. 그래도 내 화면에서는 가린다. */
  sent: boolean;
  nameHidden: boolean;
  /** 묻고 보내는 사이에 이름을 가리는 신고로 바뀌어 한 줄을 뺐다. */
  noteDropped: boolean;
  operatorContactUrl?: string;
}

/** 한 줄은 「기타」에서만 간다. 비었으면 칸을 보내지 않는다. */
export async function sendReport(
  workspaceId: string,
  target: ReportTarget,
  reason: ReportReason,
  note: string
): Promise<ReportOutcome> {
  const line = reason === "other" ? note.trim() : "";
  const res = await authedRequest(moderationPath(workspaceId, "reports"), {
    method: "POST",
    body: JSON.stringify({ target, reason, ...(line === "" ? {} : { note: line }) }),
  });
  const body = record(res.json<unknown>());
  const sent = bool(body, "sent");
  const nameHidden = bool(body, "nameHidden");
  if (sent === undefined || nameHidden === undefined) throw new WireShapeError();
  const operatorContactUrl = contactUrl(str(body, "operatorContactUrl"));
  return {
    sent,
    nameHidden,
    noteDropped: bool(body, "noteDropped") ?? false,
    ...(operatorContactUrl === undefined ? {} : { operatorContactUrl }),
  };
}

/** 문의처는 서버를 둔 사람이 적은 주소다. `https`와 `mailto`만 연다. */
export function contactUrl(raw: string | undefined): string | undefined {
  return raw !== undefined && /^(https:\/\/|mailto:)/i.test(raw) ? raw : undefined;
}

/**
 * 거절의 뜻. `gone` · `yours` · `limit`은 다시 눌러도 같아서 「다시 시도」를 세우지 않는다. 429는 하루 한도와 잠깐의 몰림이 같은 상태라서
 * 코드로 가른다.
 */
export type ReportRefusal = "gone" | "yours" | "limit" | "retry";

export function reportRefusal(error: unknown): ReportRefusal {
  if (!(error instanceof ApiError)) return "retry";
  if (error.status === 404) return "gone";
  if (error.code === "report_target_is_yours") return "yours";
  if (error.code === "report_limit_reached") return "limit";
  return "retry";
}

export const REPORT_REFUSAL_KEYS = {
  gone: "moderation.report.gone",
  yours: "moderation.report.yours",
  limit: "moderation.report.limit",
  retry: "moderation.report.failed",
} as const satisfies Record<ReportRefusal, `moderation.report.${string}`>;

/** 신고된 쪽과 자리. 보내기 전의 한 줄은 이 셋과 `nameHidden`으로 갈린다. */
export interface ReportScene {
  target: ReportTargetKind;
  /** 신고된 사람의 이름. */
  name: string;
  /** 에이전트에게는 알리고 말고가 없다. */
  agent: boolean;
  /** 신고된 사람이 관리자나 소유자다: 그 사람은 볼 사람에서 빠진다. */
  admin: boolean;
  /** `direct`는 둘만의 1:1, `closed`는 그룹과 비공개 채널, `open`은 누구나 들어오는 채널. */
  place: "direct" | "closed" | "open";
}

/** 신고된 쪽과 자리를 읽는다. 명부에 없는 사람(떠났거나 앱이 쓴 글)은 알리고 말 사람이 없는 것으로, 모르는 방은 덧붙일 말이 없는 것으로 본다. */
export function reportScene(
  target: ReportTargetKind,
  member: Pick<RosterMember, "displayName" | "kind" | "role"> | null | undefined,
  channel?: Pick<Channel, "kind" | "memberIds" | "isGroup">
): ReportScene {
  return {
    target,
    name: member?.displayName ?? "",
    agent: member?.kind !== "human",
    admin: member?.role === "owner" || member?.role === "admin",
    place:
      channel?.kind === "dm" ? (isGroupDm(channel) ? "closed" : "direct") : channel?.kind === "private" ? "closed" : "open",
  };
}

type NoticeKey = "moderation.report.notice" | "moderation.report.noticeNameHidden";

/** 보내기 전의 한 줄(D11). 누가 무엇을 보는지만 말한다. */
export function reportNotice(scene: ReportScene, nameHidden: boolean): MessageRef<NoticeKey> {
  const message = scene.target === "message";
  // 결정 문서의 말은 「이 사람의 이름과 사진」이다. 에이전트를 신고할 때만 「이 에이전트의」로 바꾼다.
  const target = !message && scene.agent ? "agent" : scene.target;
  if (nameHidden) {
    return {
      key: "moderation.report.noticeNameHidden",
      values: { target, guess: message && scene.place === "direct" ? "yes" : "no" },
    };
  }
  const admin = scene.admin && !scene.agent;
  return {
    key: "moderation.report.notice",
    values: {
      target,
      name: scene.name,
      viewers: admin ? "others" : "admins",
      unseen: message && scene.place !== "open" ? "yes" : "no",
      told: scene.agent ? "none" : admin ? "self" : "name",
    },
  };
}
