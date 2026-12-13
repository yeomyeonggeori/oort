// =============================================================================
// ADR-0226 증보 E1 · E3 (#7208, 칸 가13 ③의 코어 절반): 에이전트 글 본문의 `{{ref:N}}` 표시와
// 그 글에 달린 고른 참조 줄의 짝 규칙. **짝 판정은 이 파일 한 곳**이고, 웹 · 폰의 칩 부품은 여기서
// 돌려준 모양만 그려요.
//
// 칩은 셋이 모두 있을 때만 서요: 본문의 표시 + 그 글의 자리표 중 역할 `mention` · 순서 N인 줄 +
// 그 줄 id의 풀린 답. 사람 글의 표시 꼴은 늘 적은 글자 그대로예요(I5 ② · I10) — 본문 글자로 칩이나
// 낱말을 짓는 분기는 없어요.
//
// 「코드 밖」은 `markdown.ts`의 트리가 정해요: 인라인 코드와 코드 블록은 `code` 노드라 그 안의
// 글자는 여기까지 오지 않아요. 서버의 짝 검사(`ref_markers`)는 이 파서보다 넓게 코드로 보므로
// (들여쓴 줄 · 인용 안 펜스) 서버가 받은 글의 표시는 여기서도 표시예요. 링크도 서버처럼 세요: 링크
// 글자 안과 링크 주소 안의 표시가 모두 표시예요(서버는 백틱만 봐요). 그 표시를 링크 안에 칩으로
// 겹쳐 세울지 · 링크 옆에 낱말로 둘지는 그리는 쪽이 정하고, 여기서는 조용히 빠지지 않게 세기만 해요.
//
// 타입은 서버 계약(OpenAPI `MessageRefStub` · `ResolvedMessageRef`)의 모양 그대로예요. 화면이
// 쓰지 않는 칸(쓴 사람 · 시각 · 대신한 사람)은 결과에 옮기지 않아요.
// =============================================================================

import { parseMarkdown, type Inline } from "./markdown";

/** 글 투영의 자리표 한 줄(OpenAPI `MessageRefStub`). 대상에 관한 것은 없어요. */
export interface MessageRefStub {
  id: string;
  role: "origin" | "mention";
  kind: "message" | "channel";
  /** 0은 출처 줄, 1 ~ 5는 `{{ref:N}}`이 가리키는 고른 참조 줄. */
  ordinal: number;
}

/** 보는 사람 기준으로 푼 답 한 줄(OpenAPI `ResolvedMessageRef`). 자리표와 `id`로 이어요. */
export interface ResolvedMessageRef {
  id: string;
  role: "origin" | "mention";
  kind: "message" | "channel";
  state: "ready" | "deleted" | "hidden";
  channelId?: string;
  messageId?: string;
  seq?: number;
  rootId?: string;
  messageType?: string;
  excerpt?: string;
}

/** 본문 글자 한 조각: 평범한 글자, 또는 E1 꼴에 맞는 표시. */
export type RefSegment =
  | { kind: "text"; text: string }
  | { kind: "marker"; ordinal: number; raw: string };

/** 표시 하나가 화면에 서는 모양. 「볼 수 없음」은 대상에 관한 칸을 하나도 갖지 않아요. */
export type RefMarkerView =
  | { kind: "literal"; raw: string }
  | { kind: "word" }
  | { kind: "pending" }
  | { kind: "hidden" }
  | { kind: "deleted"; channelId: string }
  | { kind: "channel"; channelId: string }
  | {
      kind: "message";
      channelId: string;
      messageId: string;
      seq: number;
      rootId?: string;
      excerpt?: string;
      messageType?: string;
    };

// E1: 정확히 `{{ref:N}}`, N은 한 자리 1 ~ 5. 띄어쓰기 · 대문자 · 앞자리 0 · 6 이상은 표시가 아니에요.
const MARKER = /\{\{ref:([1-5])\}\}/g;

/** 글자 한 줄을 표시와 글자로 나눠요. 표시가 없으면 글자 한 조각이에요. */
export function splitRefMarkers(text: string): RefSegment[] {
  const out: RefSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(MARKER)) {
    const at = match.index ?? 0;
    if (at > last) out.push({ kind: "text", text: text.slice(last, at) });
    out.push({ kind: "marker", ordinal: Number(match[1]), raw: match[0] });
    last = at + match[0].length;
  }
  if (last < text.length || out.length === 0) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

function decodedHref(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

function collect(nodes: Inline[], found: number[]): void {
  for (const node of nodes) {
    if (node.kind === "text") {
      for (const segment of splitRefMarkers(node.text)) {
        if (segment.kind === "marker") found.push(segment.ordinal);
      }
    } else if (node.kind === "strong" || node.kind === "em") {
      collect(node.children, found);
    } else if (node.kind === "link") {
      // 서버와 같은 차례: 링크 글자 다음 주소. 주소는 파서가 퍼센트 부호로 바꿔 두므로 풀어서 읽어요.
      collect(node.children, found);
      collect([{ kind: "text", text: decodedHref(node.href) }], found);
    }
    // code: 코드 안은 글자 그대로.
  }
}

/** 본문에서 코드 밖 표시의 순서를 나온 차례대로. 렌더러와 같은 파서 트리를 읽어요. */
export function refMarkerOrdinals(body: string): number[] {
  const found: number[] = [];
  for (const block of parseMarkdown(body)) {
    if (block.kind === "paragraph") block.lines.forEach((line) => collect(line, found));
    else if (block.kind === "list") block.items.forEach((item) => collect(item, found));
  }
  return found;
}

/**
 * 표시 하나의 모양 — 짝 규칙의 한 곳.
 *
 * - 사람 글(또는 쓴 이가 에이전트인지 모를 때): 적은 글자 그대로.
 * - 에이전트 글인데 순서 N의 고른 참조 자리표가 없음: 흐린 낱말 「참조」(`word`).
 * - 자리표는 있는데 풀린 답이 아직 안 옴(`resolved`가 `undefined`): 폭을 먼저 잡은 빈 칩(`pending`).
 * - 풀린 답 목록은 왔는데 그 줄이 없음(못 읽는 글 · 스위치 꺼짐의 `[]`): 볼 수 없음 — 빈 칩이 남지 않아요.
 * - 풀린 답: 보임(글 · 대화) · 지워짐 · 볼 수 없음. 답이 모자라거나 자리표와 어긋나면 볼 수 없음.
 */
export function pairRefMarker(input: {
  ordinal: number;
  raw: string;
  authorIsAgent: boolean;
  stubs: readonly MessageRefStub[] | undefined;
  resolved: readonly ResolvedMessageRef[] | undefined;
}): RefMarkerView {
  if (!input.authorIsAgent) return { kind: "literal", raw: input.raw };
  const stub = input.stubs?.find(
    (row) => row.role === "mention" && row.ordinal === input.ordinal
  );
  if (stub === undefined) return { kind: "word" };
  const answer = input.resolved?.find((row) => row.id === stub.id);
  if (answer === undefined) return input.resolved === undefined ? { kind: "pending" } : { kind: "hidden" };
  if (answer.role !== "mention" || answer.kind !== stub.kind) return { kind: "hidden" };
  const channelId = answer.channelId;
  if (answer.state === "deleted" && channelId !== undefined) return { kind: "deleted", channelId };
  if (answer.state !== "ready" || channelId === undefined) return { kind: "hidden" };
  if (stub.kind === "channel") return { kind: "channel", channelId };
  const { messageId, seq } = answer;
  if (messageId === undefined || typeof seq !== "number") return { kind: "hidden" };
  return {
    kind: "message",
    channelId,
    messageId,
    seq,
    ...(answer.rootId !== undefined ? { rootId: answer.rootId } : {}),
    ...(answer.excerpt !== undefined ? { excerpt: answer.excerpt } : {}),
    ...(answer.messageType !== undefined ? { messageType: answer.messageType } : {}),
  };
}

/** 칩의 발췌: 앞 12자(코드 포인트)와 잘렸는지. 말줄임표는 화면의 사전 글이 붙여요(시안 R4). */
export function refChipExcerpt(excerpt: string): { text: string; cut: boolean } {
  const chars = Array.from(excerpt.trim());
  return { text: chars.slice(0, 12).join(""), cut: chars.length > 12 };
}
