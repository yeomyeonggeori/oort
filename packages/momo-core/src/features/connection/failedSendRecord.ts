import type { PendingMessage } from "../timeline/model";
import type { SendFailureKind } from "./sendFailure";
import { SEND_FAIL_REASONS, type SendFailReason } from "./sendVerdict";

// =============================================================================
// 이 기기에 남기는 「보내지 못한 글」 한 건의 모양 (#5221, #5201 S-C).
//
// 저장소를 만지는 일(열쇠·수명·정원·비밀 키 거부·로그아웃)은 웹 `chat/draftStore.ts`가 초안과 같은 규칙으로 한다.
// 여기는 **한 건을 문자열로 만들고 읽는 일**만 한다: 순수하고, 읽을 때 모양을 의심한다(손으로 고쳐졌거나 옛 판이면
// 항목이 아니다). 폰이 같은 일을 하게 되면 같은 모양을 쓴다.
//
// 읽은 행은 언제나 「못 보낸」(`failed`) 행이다. 쓸 때 보내는 중(`sending`)이던 행도 같다: 화면을 떠난 뒤의 결과를 모르는
// 글은 실패 행으로 돌아오고, 같은 멱등 키로 다시 보내면 서버가 중복을 막는다.
// =============================================================================

export interface StoredFailedSend {
  readonly row: PendingMessage;
  readonly kind: SendFailureKind | null;
  /** 마지막으로 남긴 시각(epoch ms). 수명과 정원 판정의 유일한 기준이다. */
  readonly atMs: number;
  /**
   * #6720(덧붙임): 스스로 다시 보내는 줄의 기록. 보낸 때부터 남기는 항목에만 있다. 없는 항목(옛 꼴)은 지금처럼 실패 줄로 읽는다.
   * 모양이 어긋나면 없는 것으로 읽는다(항목 자체는 버리지 않는다).
   */
  readonly send?: SendMark;
}

/** 저장된 글 하나의 보내기 줄 기록(#6720). */
export interface SendMark {
  /** 이번 5분이 시작된 때(epoch ms, 벽시계). */
  readonly firstSentAt: number;
  /** 이번 5분 안에 낸 요청 수. */
  readonly attempts: number;
  /** 이번 5분 안에 받은 「서버가 직접 낸 5xx」 수. */
  readonly serverErrors: number;
  /** 아직 날아갈 글(`active`)인가, 실패(`failed`) · 거절(`rejected`)로 끝났나. */
  readonly state: "active" | "failed" | "rejected";
  /** 마지막 실패의 이유. 없으면 `null`. */
  readonly reason: SendFailReason | null;
  /** 이 글을 쥔 실행기(창 · 앱 하나)의 id. */
  readonly owner: string;
  /** 주인이 마지막으로 살아 있던 때(epoch ms). 다른 실행기는 이로부터 20초가 넘어야 이어받는다. */
  readonly aliveAt: number;
  /**
   * #6804(덧붙임): 주인의 요청이 지금 날아가는 중이다. 다른 창은 이 글을 지우지 않는다(서버가 받았을 수 있다). 주인이 낡으면(20초) 보지 않는다.
   * 없으면 날아가는 요청이 없다(옛 꼴도 같다).
   */
  readonly inFlight?: boolean;
}

const KINDS: readonly string[] = ["offline", "server", "rejected"];
const MARK_STATES: readonly string[] = ["active", "failed", "rejected"];

export function serializeFailedSend(
  row: PendingMessage,
  kind: SendFailureKind | null,
  atMs: number,
  send?: SendMark
): string {
  return JSON.stringify(send === undefined ? { row, kind, atMs } : { row, kind, atMs, send });
}

function finiteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** 보내기 줄 기록을 읽는다. 모양이 어긋나면 `undefined`(옛 꼴과 같이 실패 줄로 읽힌다). */
function parseSendMark(value: unknown): SendMark | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const m = value as Record<string, unknown>;
  if (typeof m.firstSentAt !== "number" || !Number.isFinite(m.firstSentAt)) return undefined;
  if (typeof m.aliveAt !== "number" || !Number.isFinite(m.aliveAt)) return undefined;
  if (!finiteCount(m.attempts) || !finiteCount(m.serverErrors)) return undefined;
  if (typeof m.state !== "string" || !MARK_STATES.includes(m.state)) return undefined;
  if (typeof m.owner !== "string" || m.owner === "") return undefined;
  const reason =
    typeof m.reason === "string" && (SEND_FAIL_REASONS as readonly string[]).includes(m.reason)
      ? (m.reason as SendFailReason)
      : null;
  return {
    firstSentAt: m.firstSentAt,
    attempts: m.attempts,
    serverErrors: m.serverErrors,
    state: m.state as SendMark["state"],
    reason,
    owner: m.owner,
    aliveAt: m.aliveAt,
    ...(m.inFlight === true ? { inFlight: true } : {}),
  };
}

/** 읽을 수 없으면 `null`. 필요한 칸이 있고 모양이 맞아야 한다. 상태는 어떻게 적혀 있든 `failed`로 돌려준다. */
export function parseFailedSend(raw: string | null): StoredFailedSend | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const { row, kind, atMs, send } = value as Record<string, unknown>;
    if (typeof atMs !== "number" || !Number.isFinite(atMs)) return null;
    if (typeof row !== "object" || row === null) return null;
    const r = row as Record<string, unknown>;
    if (typeof r.clientMsgId !== "string" || r.clientMsgId === "") return null;
    if (typeof r.channelId !== "string" || r.channelId === "") return null;
    if (typeof r.authorMemberId !== "string" || r.authorMemberId === "") return null;
    if (typeof r.body !== "string") return null;
    if (typeof r.createdAtMs !== "number" || !Number.isFinite(r.createdAtMs)) return null;
    if (r.sinceSeq !== null && typeof r.sinceSeq !== "number") return null;
    if (r.attachments !== undefined && !Array.isArray(r.attachments)) return null;
    // 묶음의 둘째 행이 들고 다니는 앞 메시지의 열쇠(#5453). 문자열이 아니면 순서 규칙을 읽을 수 없으니 항목이 아니다.
    if (r.after !== undefined && (typeof r.after !== "string" || r.after === "")) return null;
    const mark = parseSendMark(send);
    return {
      row: { ...(r as unknown as PendingMessage), status: "failed" },
      kind: typeof kind === "string" && KINDS.includes(kind) ? (kind as SendFailureKind) : null,
      atMs,
      ...(mark === undefined ? {} : { send: mark }),
    };
  } catch {
    return null;
  }
}
