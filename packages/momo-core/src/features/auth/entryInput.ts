import type { FailureMessage } from "./failureMessage";
import { isDesktopLoginAction, isDeviceLinkAction, parseJoinDeepLink } from "./deepLink";
import { leadingInviteCode, readInviteAddress, type InviteAddressReading } from "./inviteAddress";
import { normalizeServerUrl, webAuthority } from "../../lib/serverUrl";
import { CLAIM_PATH_PREFIX, readClaimToken } from "./claimPath";

// =============================================================================
// 한 칸 판별 (ADR-0193 D7, #2808 OB2-2, #6728 P1).
//
// 웹 D0와 폰 주소·초대 한 칸이 같은 규칙으로 팀 주소·초대 링크·claim 링크를 가른다.
// 사람은 메신저 창에서 통째로 복사해 온 문단, 따옴표, 줄바꿈, 앞뒤 공백을 그대로
// 붙여 넣는다. 그래서 순서는 (1) 잡음을 걷고 (2) 링크 모양 낱말을 먼저 찾고
// (3) 그 낱말 하나를 판정한다. 플랫폼 의존이 없는 순수 함수다.
//
// 갈래:
//   invite  `https://host/join?code=…`, `https://host/?code=…`, `?join=…`,
//           `oort://join?server=…&code=…`(읽는 함수는 `inviteAddress.ts`), 초대 코드만(서버 없음).
//   claim   `https://host/claim/<token>`
//   server  `team.example.com`, `http://10.0.0.5:8080/`, `https://Team.Example.com`
//   invalid 그 밖. 무엇을 넣으면 되는지 사전 키로 말한다.
//
// `oort://claim/…`의 모양은 #2812(OB2-6)의 계약이라 여기서 새로 정하지 않는다.
// 알아보되 이 칸에서는 받지 않는다고 말한다.
// =============================================================================

export type EntryDecision =
  | { kind: "empty" }
  | { kind: "invite"; serverUrl: string; inviteCode: string }
  | { kind: "claim"; origin: string; token: string }
  | { kind: "server"; base: string }
  | { kind: "invalid"; message: FailureMessage };

/** 붙여 넣기에 딸려 오는 보이지 않는 글자: 폭 없는 공백·BOM·방향 표시. */
const INVISIBLE = /[\u200B-\u200F\u2060\uFEFF]/g;

/** 링크를 감싸는 따옴표·괄호·꺾쇠, 문장 끝 구두점. */
const WRAPPERS = /^[\s"'`“”‘’<(（「『[]+|[\s"'`“”‘’>)）」』\].,;:!?。、]+$/g;

const LINK_TOKEN = /(?:oort|momo|https?):\/?\/?[^\s"'`“”‘’<>）」』]+/gi;

const MSG_UNKNOWN = "auth.entry.invalidAddress";
const MSG_CLAIM_BROKEN = "auth.entry.incompleteClaim";
const MSG_CLAIM_SCHEME = "auth.entry.unsupportedClaim";
const MSG_DEVICE_LINK = "auth.entry.deviceLink";
const MSG_INVITE_CUT = "auth.entry.incompleteInvite";

function strip(value: string): string {
  return value.replace(INVISIBLE, "").replace(WRAPPERS, "");
}

/**
 * 링크 낱말 안에 다른 링크의 머리가 이어 붙은 자리(`…comhttps://…`, `…:6051oort://…`, `…/oortoort://…`).
 * 칸에 미리 채운 앞 서버 주소 뒤에 새 링크를 붙여 넣으면 생기는 모양이다. 앞 글자가 `=`·`&`·`?`·`%`인
 * 자리(`?server=https://…`)는 한 링크의 안쪽이라 가르지 않는다.
 *
 * lookbehind 정규식 대신 앞 글자를 직접 검사한다(Hermes 호환성 보존).
 */
const SCHEME_HEAD = /(?:oort|momo|https?):\/\//gi;
const GLUED_PREFIX = /[A-Za-z0-9/]/;

/** 이어 붙은 링크는 마지막 온전한 링크만 남긴다(붙여 넣은 쪽이 뒤에 온다). */
function lastGluedLink(link: string): string {
  let start = 0;
  for (const hit of link.matchAll(SCHEME_HEAD)) {
    const index = hit.index ?? 0;
    if (index > 0 && GLUED_PREFIX.test(link[index - 1] ?? "")) start = index;
  }
  return link.slice(start);
}

/**
 * 점이 든 호스트 이름의 마지막 마디가 `http`·`https`로 끝나면(`…comhttps`) 앞 주소 뒤에 링크 머리가 이어
 * 붙다 잘린 글이다. 그런 최상위 이름은 없다. 점 없는 이름(`team-oort`, `localhttp`)과 제품 이름으로 끝나는
 * 이름(`corp.teamoort`)은 사내 주소로 흔해서 가르지 않는다 — 온전한 링크가 이어 붙은 글은 `://`로 이미 갈린다.
 */
function hostIsGlued(host: string): boolean {
  const labels = host.toLowerCase().split(".");
  if (labels.length < 2) return false;
  return /.https?$/.test(labels[labels.length - 1] ?? "");
}

/** 붙여 넣은 덩어리에서 판정할 낱말 하나를 고른다. 링크가 있으면 첫 링크. */
export function pickEntryToken(raw: string): string {
  const cleaned = raw.replace(INVISIBLE, "").trim();
  if (cleaned === "") return "";
  const links = cleaned.match(LINK_TOKEN)?.map(lastGluedLink);
  if (links && links.length > 0) {
    // 초대 카드처럼 링크 여럿이 든 글이면 초대·claim 링크를 앞세운다.
    const preferred =
      links.find((link) => /^(?:oort|momo):/i.test(link)) ??
      links.find((link) => /\/claim\//i.test(link)) ??
      links.find((link) => /[?&#/]code=|[?&]join=/i.test(link)) ??
      links[0];
    return strip(preferred);
  }
  const words = cleaned.split(/\s+/).map(strip).filter(Boolean);
  return words.length === 1 ? words[0] : strip(cleaned);
}

function looksLikeHost(token: string): boolean {
  if (/\s/.test(token)) return false;
  const host = token.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0] ?? "";
  if (host === "") return false;
  const name = host.replace(/:\d+$/, "").toLowerCase();
  if (name === "localhost") return true;
  if (/^\[[0-9a-f:]+\]$/i.test(name)) return true;
  return (
    name.includes(".") && !name.startsWith(".") && !name.endsWith(".") && !hostIsGlued(name)
  );
}

function fromCustomScheme(token: string): EntryDecision | null {
  if (!/^(?:oort|momo):/i.test(token)) return null;
  const invite = readInviteAddress(token);
  if (invite?.kind === "invite") return invite;
  // 쓸 수 없는 초대의 페이지가 여는 「oort에서 로그인」: 서버만 알려 준다.
  const base = parseJoinDeepLink(token)?.serverUrl;
  if (base) return { kind: "server", base };
  if (invite) return { kind: "invalid", message: { key: MSG_INVITE_CUT } };
  const action = token.replace(/^(?:oort|momo):\/*/i, "").split(/[/?#]/)[0]?.toLowerCase();
  if (action === "claim") return { kind: "invalid", message: { key: MSG_CLAIM_SCHEME } };
  if (action === "link") return { kind: "invalid", message: { key: MSG_DEVICE_LINK } };
  return { kind: "invalid", message: { key: MSG_UNKNOWN } };
}

function fromWebUrl(token: string): EntryDecision | null {
  if (!/^https?:\/\//i.test(token)) return null;
  let url: URL;
  try {
    url = new URL(token);
  } catch {
    return { kind: "invalid", message: { key: MSG_UNKNOWN } };
  }
  // `https://가@나/…`는 「가」로 읽히지만 「나」로 간다. 초대도 서버 주소도 아니다(ADR-0243 D1).
  if (url.hostname === "" || hostIsGlued(url.hostname) || webAuthority(token)?.includes("@")) {
    return { kind: "invalid", message: { key: MSG_UNKNOWN } };
  }
  const path = url.pathname;
  const lower = path.toLowerCase();
  if (lower === "/claim" || lower.startsWith(CLAIM_PATH_PREFIX)) {
    // 경로 머리의 대소문자만 접는다. 토큰은 대소문자를 가리므로 그대로 둔다.
    const claimToken = readClaimToken(
      `${CLAIM_PATH_PREFIX}${path.slice(CLAIM_PATH_PREFIX.length)}`
    );
    return claimToken === null
      ? { kind: "invalid", message: { key: MSG_CLAIM_BROKEN } }
      : { kind: "claim", origin: url.origin, token: claimToken };
  }
  const invite = readInviteAddress(token);
  if (invite) return invite.kind === "invite" ? invite : { kind: "invalid", message: { key: MSG_INVITE_CUT } };
  const checked = normalizeServerUrl(`${url.origin}${url.pathname}`);
  return checked.ok
    ? { kind: "server", base: checked.base }
    : { kind: "invalid", message: { key: MSG_UNKNOWN } };
}

/** 한 칸 입력의 판정. 웹과 폰에서 같은 입력에 늘 같은 답을 낸다. */
export function classifyEntry(raw: string): EntryDecision {
  const token = pickEntryToken(raw);
  if (token === "") return { kind: "empty" };

  const custom = fromCustomScheme(token);
  if (custom) return custom;

  const web = fromWebUrl(token);
  if (web) return web;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) {
    return {
      kind: "invalid",
      message: { key: "auth.entry.invalidScheme" },
    };
  }

  // 스킴 없이 온 주소(`team.example.com:8080`, `team.example.com/join?code=…`)는 https로 읽는다.
  const bare = looksLikeHost(token) && fromWebUrl(`https://${token}`);
  if (bare) return bare;

  if (leadingInviteCode(token) === token) {
    return { kind: "invite", serverUrl: "", inviteCode: token };
  }

  return { kind: "invalid", message: { key: MSG_UNKNOWN } };
}

/**
 * 폰의 스캐너가 찍은 QR 하나(ADR-0243 D10). 초대인지는 한 칸 입력과 같은 함수(`readInviteAddress`)가 답한다. QR은 사람이 옮겨 적은 글이
 * 아니라 낱말 하나라서, 서버 주소나 코드만 든 QR은 「그 밖」이다.
 */
export type ScanDecision =
  | InviteAddressReading
  /** 기기 연결(`oort://link`). 서버와 토큰을 읽는 것은 링크로 열었을 때와 같은 자리다. */
  | { kind: "deviceLink" }
  /** 데스크탑 로그인(`oort://desktop-login`, ADR-0237). */
  | { kind: "desktopLogin" }
  | { kind: "other" };

export function classifyScan(raw: string): ScanDecision {
  const invite = readInviteAddress(raw);
  if (invite) return invite;
  if (isDeviceLinkAction(raw)) return { kind: "deviceLink" };
  if (isDesktopLoginAction(raw)) return { kind: "desktopLogin" };
  return { kind: "other" };
}

/** 서버 주소에서 사람에게 보일 부분(스킴 없이 호스트·포트·경로). */
export function serverLabel(base: string): string {
  return base.replace(/^https?:\/\//i, "");
}
