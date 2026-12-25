import type { Message, MessageAttachment } from "../../lib/api";
import { isAgentAuthored, type AuthorKind } from "../timeline/serverResultAuthor";
import { idKey } from "../workspace/directory";

// 앱 아이콘 후보 카드인가 (#8158, ADR-0240 D3 · D5). 대화의 줄마다 묻는 판정이라 만들기의 나머지(`model.ts`)와 따로 둔다: 이 파일만 첫
// 화면 묶음에 든다.

/** 한 부탁에 오는 그림. 서버가 한 장을 네 칸으로 자르고, 넷이 다 저장되지 않으면 카드도 없다. */
export const APP_ICON_PICTURES = 4;

/** 카드가 읽는 그 글의 사실. */
export type AppIconMessage = Pick<Message, "props" | "state" | "attachments">;

/** 서버가 `props.appIcon`에 적는 것. 모양은 믿지 않고 읽는다. */
const made = ({ props }: AppIconMessage) => (props?.appIcon ?? {}) as { v?: unknown; forMemberId?: unknown };

/** 후보 넷이 붙은 답이면 그림을 서버가 자른 차례(왼쪽 위부터)로 준다. 아니면 `null`이고 보통 글이다. */
export function appIconPicturesOf(message: AppIconMessage): MessageAttachment[] | null {
  const pictures = message.attachments ?? [];
  return message.state !== "deleted" && message.props?.kind === "app_icon" && made(message).v === 1 &&
    pictures.length === APP_ICON_PICTURES && pictures.every(({ mime }) => mime === "image/png")
    ? [...pictures].sort((a, b) => (a.name < b.name ? -1 : 1))
    : null;
}

/**
 * **내가 부탁한** 후보인가. 누르는 것은 부탁한 사람만이라, 다른 사람의 답이거나 에이전트가 쓴 글이 아니면 `null`이다. 누구의 부탁인지는
 * 서버가 실행의 요청자에서 적는다(`props.appIcon.forMemberId`).
 */
export function myAppIconPicturesOf(
  message: AppIconMessage,
  authorKind: AuthorKind | null | undefined,
  viewerId: string | null | undefined
): MessageAttachment[] | null {
  const { forMemberId } = made(message);
  return typeof forMemberId === "string" && idKey(forMemberId) === idKey(viewerId ?? "") && isAgentAuthored(authorKind) ? appIconPicturesOf(message) : null;
}
