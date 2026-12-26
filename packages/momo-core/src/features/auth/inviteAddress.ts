import { webAuthority } from "../../lib/serverUrl";
import { disguisesServer, isJoinAction, joinCodeOnPage, parseJoinDeepLink } from "./deepLink";

// =============================================================================
// 초대 주소 하나 (ADR-0243 D1, #4253).
//
//     https://<서버>/join?code=<초대 코드>
//
// 붙이는 글 · QR · 서버가 만드는 링크가 모두 이 모양이다. 짓는 함수와 읽는 함수가 여기 하나씩 있고, 한 칸 입력
// (`entryInput.ts`)과 폰의 스캐너가 같은 함수로 읽는다(D10). 이미 보낸 옛 모양(`oort://join` · `momo://join` · `?code=` ·
// `?join=` · `#…?code=`)도 모두 여기서 읽는다(D11).
//
// 웹 주소에서는 그 주소의 호스트가 곧 서버다. 붙어 온 `server`는 읽지 않고, 호스트를 속일 수 있는 `@`가 든 주소
// (`https://가@나/…`)는 초대가 아니다. 앱 링크의 `server=가@나`도 그렇다. 읽는 모양은 사본에서 가리는 모양(D12, `momo-wire/src/invite_link.rs`)을 넘지 않는다:
// 서버와 같은 사례 파일로 시험이 견준다.
//
// 초대 코드는 bearer 비밀이다. 여기서는 읽어서 돌려줄 뿐 어디에도 적지 않는다.
// =============================================================================

/** 붙이는 주소이자 QR의 내용. `serverBaseUrl`은 길이 붙지 않은 서버 주소다. */
export function inviteAddress(serverBaseUrl: string, code: string): string {
  return `${serverBaseUrl}/join?code=${encodeURIComponent(code)}`;
}

export type InviteAddressReading =
  /** `serverUrl`은 서버 없이 온 `oort://join?code=`에서만 `""`이다. */
  | { kind: "invite"; serverUrl: string; inviteCode: string }
  /** 초대 주소인데 코드가 빠졌거나 잘렸다. */
  | { kind: "incomplete" };

/**
 * 서버가 만드는 초대 코드가 맨 앞에 있으면 그 코드, 없으면 `""`. base64url, 16~64바이트라 22~86자다(migration 003).
 * 바로 뒤에 말이 붙어 온 것(`…code=<코드>로 들어와요`)에서도 코드만 읽는다.
 */
export function leadingInviteCode(value: string): string {
  return /^[A-Za-z0-9_-]{22,86}(?![A-Za-z0-9_-])/.exec(value)?.[0] ?? "";
}

/** 낱말 하나를 초대 주소로 읽는다. 초대 주소가 아니면 `null`이다(서버 주소 · 기기 연결 링크 · 코드만 있는 글도). */
export function readInviteAddress(raw: string): InviteAddressReading | null {
  const address = raw.trim();
  if (isJoinAction(address)) {
    if (disguisesServer(address)) return null;
    const join = parseJoinDeepLink(address);
    return join && join.inviteCode !== "" ? { kind: "invite", ...join } : { kind: "incomplete" };
  }
  if (webAuthority(address)?.includes("@") ?? true) return null;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const said = joinCodeOnPage(url);
  const inviteCode = leadingInviteCode(said);
  if (inviteCode !== "") return { kind: "invite", serverUrl: url.origin, inviteCode };
  // 코드 모양이 아닌 `code=`는 초대가 드나드는 자리(`/join` · 첫 화면)에서만 잘린 초대다. 다른 길의 `code=`는 남의 것이다.
  const cut = /^\/join\/?$/i.test(url.pathname) || (url.pathname === "/" && said !== "");
  return cut ? { kind: "incomplete" } : null;
}
