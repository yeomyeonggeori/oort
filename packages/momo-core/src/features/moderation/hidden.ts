import type { Message } from "../../lib/api";
import { resolvedOriginRef, originRefStub, type MessageRefStub, type ResolvedMessageRef } from "../timeline/originRef";

// =============================================================================
// 「이 글을 가릴까」 (ADR-0241 D5). 웹 · 데스크탑 · 폰이 이 함수 하나로 정한다.
//
// 서버는 글을 그대로 주고 가리는 것은 앱이다. 글 하나가 여러 자리(대화 · 인용 · 고정 · 검색 · 받은함 · 다시 알림 · 에이전트를 부른 말)로
// 실려 오므로, 자리마다 따로 정하면 한 곳에서 샌다. 재료는 둘이다: 내가 신고한 글과 내가 차단한 사람. 차단은 글의 번호만으로는 알 수 없어서
// 쓴 사람과 부탁한 사람을 함께 받는다. 자리가 아는 것만 넣으면 되고, 모르는 칸은 비운다.
//
// 첫 묶음에 드는 파일이다. 가린 글의 모양과 말은 `hiddenLook.ts`에 따로 둔다.
// =============================================================================

/** 왜 가렸나. 표시(깃발 · 금지 표시)와 화면 읽기의 말이 이것으로 갈린다. */
export type HiddenMark = "reported" | "blocked";

/** 가리기의 재료. 번호는 모두 소문자다. */
export interface HiddenBook {
  /** 내가 신고한 글. 상태(받았어요 · 처리했어요 · 볼 사람 없음 · 기간 지남)는 가리기에 상관없다. */
  readonly reported: ReadonlySet<string>;
  /** 내가 차단한 사람과 그 사람의 개인 에이전트(`hiddenAuthors`). 없으면 차단한 사람이 없다. */
  readonly blocked?: ReadonlySet<string>;
}

/** 정할 글이 아는 것. 글의 번호를 모르는 자리(부른 글이 없는 실행)는 비운다. */
export interface HiddenSubject {
  readonly messageId?: string | null;
  readonly authorMemberId?: string | null;
  /** 에이전트에게 부탁한 사람(「○○ 님 요청」). */
  readonly requesterMemberId?: string | null;
  /** 「○○ 님 요청」 글인데 누가 부탁했는지 묻는 중이다. */
  readonly asking?: boolean;
  /** 승인을 묻는 카드. 차단해도 승인은 그대로다(D6). 신고한 카드는 가린다. */
  readonly approval?: boolean;
}

/** `unknown`은 아직 모른다는 뜻이다(목록을 한 번도 못 읽었거나 부탁한 사람을 묻는 중). 가려야 하는지 모르므로 그리지 않는다. */
export type HiddenVerdict = HiddenMark | "unknown" | null;

export function hiddenVerdict(book: HiddenBook | null, subject: HiddenSubject): HiddenVerdict {
  const { messageId, authorMemberId, requesterMemberId } = subject;
  if (!messageId && !authorMemberId && !requesterMemberId) return null;
  if (book === null) return "unknown";
  const blocked = subject.approval ? undefined : book.blocked;
  const isBlocked = (id: string | null | undefined) => !!id && blocked?.has(id.toLowerCase()) === true;
  // 둘 다면 금지 표시다(D5).
  if (isBlocked(authorMemberId) || isBlocked(requesterMemberId)) return "blocked";
  if (messageId && book.reported.has(messageId.toLowerCase())) return "reported";
  return subject.asking && blocked?.size ? "unknown" : null;
}

/** 부탁한 사람을 찾은 답. 번호(소문자) → 사람. 끝내 모르면 `null`이다(게스트에게는 서버가 알려 주지 않는다): 그 글은 보인다. */
export type HiddenRequesters = ReadonlyMap<string, string | null>;

type SaidMessage = Pick<Message, "id" | "authorMemberId"> & {
  readonly type?: string;
  readonly state?: string;
  readonly refs?: readonly MessageRefStub[];
  readonly resolvedRefs?: readonly ResolvedMessageRef[];
};

/** 글 하나(대화 · 인용 · 고정 · 검색의 답)가 아는 것. 부탁한 사람은 글에 실린 답이 먼저이고, 없으면 따로 물어 둔 것(`requesters`)이다. */
export function hiddenSubjectOf(message: SaidMessage, requesters?: HiddenRequesters): HiddenSubject {
  const said = { messageId: message.id, authorMemberId: message.authorMemberId, approval: message.type === "approval_request" };
  if (originRefStub(message) === null) return said;
  const inline = resolvedOriginRef(message)?.onBehalfOfMemberId;
  if (inline !== undefined) return { ...said, requesterMemberId: inline };
  const asked = requesters?.get(message.id.toLowerCase());
  return asked === undefined ? { ...said, asking: true } : { ...said, requesterMemberId: asked };
}
