import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { ApiError, type MembershipRole } from "../../lib/api";
import { normalizeServerUrl } from "../../lib/serverUrl";
import { inviteAddress } from "../auth/inviteAddress";
import type { RoleLabels } from "../directory/model";
import { createInvite, type CreatedInvite, type InviteInput } from "./api";
import { shownInviteName } from "./inviteCard";
import {
  buildInviteMailto,
  buildJoinLink,
  GUEST_INVITES_PAUSED_CODE,
  inviteCardText,
  inviteRoles,
  percentEncode,
  type Choice,
} from "./model";

// =============================================================================
// 초대를 만들고 건네는 규칙 (ADR-0243 D1 · D3 · D11 · D13, #4253). 웹 · 맥의 초대 창과 폰의 「멤버 초대」가 함께 쓴다.
//
// 건네는 것은 둘 중 하나다.
//   page  눌러서 여는 `https://<서버>/join?code=…` 한 줄과 초대 한 줄. 서버가 이 페이지를 그린다고 말할 때(`joinPage`)만이다.
//   app   지금까지의 여섯 줄 글과 `oort://join` 링크(`model.ts`의 `inviteCardText` 그대로). 옛 서버, 스위치가 꺼진 서버, 바깥에서
//         안 열리는 주소다.
// 어느 쪽이든 QR의 내용은 글에 선 주소와 같은 글자다(`link`). 초대 코드는 여기서 어디에도 적지 않는다.
// =============================================================================

const DAY_MS = 86_400_000;

type FormatMessage = LocaleService["formatMessage"];

// ---- 만들기 -------------------------------------------------------------------

/** 카드의 말을 정하는 둘. 함께 보낸 초대에만 만든 사람의 이름과 날짜가 실린다(D2). `LocaleService.context`의 값이다. */
export interface InviteCardVoice {
  locale: string;
  timeZone: string;
}

/** 만든 초대와, 서버가 받아 둔 카드의 말. `null`이면 카드에 워크스페이스 이름뿐이다. */
export interface IssuedInvite extends CreatedInvite {
  voice: InviteCardVoice | null;
}

/** 역할의 선택지. 「관리자」는 소유자에게만 선다(D13): 다른 사람이 만들면 서버가 403이다. 아직 역할을 모르면 숨긴다. */
export function inviteRoleChoices(
  viewer: MembershipRole | undefined,
  labels: RoleLabels | null | undefined,
  formatMessage: FormatMessage
): Choice[] {
  return inviteRoles(labels, formatMessage).filter((choice) => choice.id !== "admin" || viewer === "owner");
}

/** 서버가 받는 가장 먼 만료(D3)와, 거기서 덜고 보내는 여유. 서버는 자기 시계로 5분까지만 봐준다. */
const LONGEST_MS = 30 * DAY_MS;
const FAST_CLOCK_MS = 15 * 60_000;

/**
 * 고른 기간이 끝나는 때. 만료는 이 기기의 시계로 정해서 보내므로, 시계가 조금 빠르면 가장 긴 30일은 서버의 한도를 넘어 거절된다. 그래서
 * 한도에 닿는 기간만 15분을 덜어 둔다. 고르는 칸에 적는 날짜도 이 값이다: 보여 준 날과 보낸 날이 다르지 않다.
 */
export function inviteExpiresAtMs(days: number, nowMs = Date.now()): number {
  return nowMs + Math.min(days * DAY_MS, LONGEST_MS - FAST_CLOCK_MS);
}

/** 관리자로 들어오는 초대는 언제나 한 명 · 7일이다(D3). 7일은 서버가 자기 시계로 센다. 기기 시계가 빨라도 거절당하지 않는다. */
export function inviteInput(role: string, maxUses: number, days: number, nowMs = Date.now()): InviteInput {
  return role === "admin" ? { role, maxUses: 1 } : { role, maxUses, expiresAtMs: inviteExpiresAtMs(days, nowMs) };
}

/**
 * 초대를 만든다. 서버가 모르는 언어나 시간대라고 하면 그 둘 없이 한 번 더 부른다: 카드가 짧아질 뿐 초대는 멀쩡하다. 거절한 요청은
 * 아무것도 남기지 않아서 초대가 둘이 되지 않는다.
 */
export async function issueInvite(workspaceId: string, input: InviteInput, voice: InviteCardVoice): Promise<IssuedInvite> {
  try {
    return { ...(await createInvite(workspaceId, { ...input, ...voice })), voice };
  } catch (error) {
    if (!(error instanceof ApiError) || !VOICE_REFUSED.has(error.code ?? "")) throw error;
    return { ...(await createInvite(workspaceId, input)), voice: null };
  }
}

const VOICE_REFUSED: ReadonlySet<string> = new Set(["invite_locale_unknown", "invite_time_zone_unknown"]);

const REFUSALS: ReadonlyMap<string, PlainMessageKey> = new Map([
  [GUEST_INVITES_PAUSED_CODE, "settings.invite.guestInvitesPaused"],
  ["invite_owner_required", "settings.invite.adminOwnerOnly"],
  ["admin_invite_one_person", "settings.invite.adminOnePerson"],
  ["admin_invite_expiry_too_far", "settings.invite.adminSevenDays"],
  ["invite_expiry_too_far", "settings.invite.expiryTooFar"],
]);

/** 서버가 초대를 거절한 까닭. 까닭을 모르는 실패면 `null`이다. */
export function inviteRefusalKey(error: unknown): PlainMessageKey | null {
  if (!(error instanceof ApiError)) return null;
  // 까닭이 적히지 않은 403은 「소유자도 관리자도 아니다」다.
  return REFUSALS.get(error.code ?? "") ?? (error.status === 403 ? "settings.invite.operatorOnly" : null);
}

// ---- 건네기 -------------------------------------------------------------------

export interface InviteShare {
  kind: "page" | "app";
  /** 받는 사람의 앱이 들어갈 서버. */
  serverBaseUrl: string;
  /** 글에 선 주소이자 QR의 내용. */
  link: string;
  /** 복사 · 공유 · 메일의 글. */
  text: string;
  /** 메일 초안(받는 사람 없음). */
  mailto: string;
  /** 같은 컴퓨터나 같은 망에서만 열리는 주소라서 여섯 줄 글로 돌아갔다. */
  nearbyOnly: boolean;
}

export function inviteShare(
  { workspaceName, appBaseUrl, issued }: { workspaceName: string; appBaseUrl: string; issued: CreatedInvite },
  formatMessage: FormatMessage
): InviteShare {
  // 옛 서버와 스위치가 꺼진 서버에서는 공개 주소가 와도 읽지 않는다: 글자까지 지금 그대로다.
  const told = issued.joinPage === true && issued.publicBaseUrl ? normalizeServerUrl(issued.publicBaseUrl) : null;
  const serverBaseUrl = told?.ok ? told.base : appBaseUrl;
  const nearbyOnly = issued.joinPage === true && !told?.ok && opensOnlyNearby(serverBaseUrl);
  // 길이 붙은 서버 주소에는 초대 페이지가 없다(D1). 여섯 줄 글의 `server=`는 그 길까지 싣는다.
  if (issued.joinPage === true && !nearbyOnly && /^https?:\/\/[^/]+$/.test(serverBaseUrl)) {
    const link = inviteAddress(serverBaseUrl, issued.code);
    const line = formatMessage("settings.invite.cardTitle", { workspace: shownInviteName(workspaceName) });
    // 주소는 줄에 혼자 선다. 조사나 문장부호가 붙으면 메신저가 그것까지 주소로 읽는다(D11).
    const text = `${line}\n${link}`;
    return {
      kind: "page",
      serverBaseUrl,
      link,
      text,
      mailto: `mailto:?subject=${percentEncode(line)}&body=${percentEncode(text)}`,
      nearbyOnly,
    };
  }
  const card = {
    workspaceName,
    serverBaseUrl,
    code: issued.code,
    expiresAtMs: issued.invite.expiresAtMs,
    maxUses: issued.invite.maxUses,
  };
  return {
    kind: "app",
    serverBaseUrl,
    link: buildJoinLink(serverBaseUrl, issued.code),
    text: inviteCardText(card),
    mailto: buildInviteMailto(card),
    nearbyOnly,
  };
}

/**
 * 같은 컴퓨터나 같은 망에서만 열리는 주소인가(D11). 이름만 보고 답하고 어디에도 묻지 않는다: 바깥에서 닿지 않는 것이 분명한 주소만
 * 센다(루프백 · 사설망 · 통신사 공유 주소 · 점 없는 이름 · 사내에서만 쓰는 끝 이름).
 */
export function opensOnlyNearby(base: string): boolean {
  let host: string;
  try {
    host = new URL(base).hostname.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  } catch {
    return false;
  }
  if (host.includes(":")) return /^(?:::1?$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/.test(host);
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (ip) {
    const [first, second] = [Number(ip[1]), Number(ip[2])];
    return (
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    );
  }
  return !host.includes(".") || /\.(?:localhost|local|lan|home|corp|internal|intranet|home\.arpa)$/.test(host);
}
