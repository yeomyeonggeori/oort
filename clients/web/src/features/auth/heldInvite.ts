import {
  parseJoinFromPageUrl,
  urlWithoutJoinParams,
  type JoinPrefill,
} from "@momo/core/features/auth/deepLink";
import { isCliConsentPath } from "@/features/cliLogin/cliConsentPath";
import { isGithubHandoffPath } from "@/features/github/handoff";
import { isOauthConsentPath } from "@/features/hostedAgents/oauthConsentPath";
import { IS_TAURI } from "@/lib/env";
import { isClaimPath } from "./claimPath";

// =============================================================================
// 웹으로 온 초대 하나를 이 탭에 잠깐 들고 있는 자리 (ADR-0243 D9 · I-10, #4253).
//
// 초대 코드는 bearer 비밀이라 주소에서 읽는 즉시 지운다. 그래도 새로 고침에 초대를 잃지 않게 이 탭의 `sessionStorage`에 30분 남긴다.
// 탭을 닫으면 없어지는 저장소라 함께 쓰는 컴퓨터에 남지 않고, 방문 기록에 주소가 남는 것보다 넓지 않다.
//
//   든다    앱이 뜰 때의 주소, 열려 있는 탭에서 `#` 뒤만 바뀐 주소, 첫 화면에 붙여 넣은 이 서버의 초대
//   지운다  참여 · 로그인 · 로그아웃했을 때(같은 브라우저의 다른 탭에서 한 것도), 화면이 초대를 놓았을 때(로그인 걸음 · 다른 서버 · 새 링크 넣기 · 확인 창 닫기),
//           끝난 초대라는 답이 왔을 때, 이 탭이 다른 실경로(`/claim` · `/oauth` · `/github`)로 옮겨 갔을 때, 30분이 지났을 때
//
// 저장소가 막힌 브라우저에서는 이 페이지의 기억에만 든다: 새로 고치면 잃는다(그 전과 같다). 데스크탑 앱은 적지 않는다: 초대가 주소가
// 아니라 셸로 오고 다른 서버의 것일 수 있다(#5785).
// =============================================================================

const KEY = "momo.join.invite.v1";

/** 초대가 온 때부터 센다. 새로 고쳐도 늘지 않는다. */
export const INVITE_HOLD_MS = 30 * 60_000;

interface HeldInvite {
  code: string;
  until: number;
}

/** 저장소에 적지 못했을 때만 찬다. */
let memory: HeldInvite | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<(prefill: JoinPrefill) => void>();

function stored(): HeldInvite | null {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? "null") as HeldInvite | null;
  } catch {
    return null;
  }
}

function heldInvite(): HeldInvite | null {
  const held = stored() ?? memory;
  if (!held) return null;
  // 그 사이 시계가 조금 뒤로 맞춰져도 초대를 잃지 않는다. 곱절보다 먼 때는 우리가 적은 것이 아니다.
  const left = held.until - Date.now();
  if (typeof held.code === "string" && held.code !== "" && left > 0 && left < 2 * INVITE_HOLD_MS) return held;
  releaseInvite();
  return null;
}

/** 때가 되면 화면이 떠 있어도 지운다. */
function releaseInTime(): void {
  clearTimeout(timer);
  const held = heldInvite();
  if (held) timer = setTimeout(releaseInTime, held.until - Date.now());
}

/** 이 서버의 초대를 지금부터 30분 든다. 앞에 들고 있던 것은 버린다. */
export function holdInvite(code: string): void {
  if (IS_TAURI) return;
  const held = { code, until: Date.now() + INVITE_HOLD_MS };
  try {
    sessionStorage.setItem(KEY, JSON.stringify(held));
    memory = null;
  } catch {
    memory = held;
  }
  releaseInTime();
}

/** 들고 있던 초대를 지운다. `code`를 주면 그 초대일 때만 지운다(그 사이 다른 초대가 왔으면 그것은 남는다). */
export function releaseInvite(code?: string): void {
  if (code !== undefined && heldInvite()?.code !== code) return;
  clearTimeout(timer);
  memory = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // 막힌 저장소에는 적은 것도 없다.
  }
}

/** 초대를 읽지 않는 실경로. 저마다 제 화면이 있다(`App.tsx`가 같은 판정으로 가른다). */
function onAnotherScreen(): boolean {
  const { pathname } = window.location;
  return [isClaimPath, isOauthConsentPath, isCliConsentPath, isGithubHandoffPath].some((is) => is(pathname));
}

/** 이 페이지의 초대: 주소에 있는 것, 없으면 이 탭이 들고 있는 것. 읽기만 한다. */
export function pageInvite(): JoinPrefill | null {
  if (typeof window === "undefined" || onAnotherScreen()) return null;
  const linked = parseJoinFromPageUrl(window.location.href);
  if (linked || IS_TAURI) return linked;
  const held = heldInvite();
  return held && { serverUrl: "", inviteCode: held.code };
}

/**
 * 주소창에서 초대를 지운다. 초대 페이지의 길(`/join`)로 뜬 앱은 앱의 길로 옮긴다: 그 길을 새로 고치면 서버가 답하는데, 코드가 빠진
 * 주소라 「링크가 잘려서 왔어요」가 된다.
 */
function cleanAddress(): void {
  const url = new URL(urlWithoutJoinParams(window.location.href));
  if (/^\/join(?:\/|$)/.test(url.pathname)) url.pathname = "/";
  if (url.href !== window.location.href) window.history.replaceState(null, "", url.href);
}

function takeFromAddress(): JoinPrefill | null {
  const linked = parseJoinFromPageUrl(window.location.href);
  if (!linked) return null;
  holdInvite(linked.inviteCode);
  cleanAddress();
  return linked;
}

function onAddressChange(): void {
  const linked = takeFromAddress();
  if (linked) for (const listener of [...listeners]) listener(linked);
}

/**
 * 주소의 초대를 꺼내 들고, 그 뒤로 `#` 뒤만 바뀌는 것도 지켜본다. 앱이 뜰 때 첫 그림 앞에서 부른다(`main.tsx`): 라우터보다 먼저 들어야
 * 라우터의 자리에 코드가 서지 않는다. 여러 번 불러도 한 번 부른 것과 같다.
 */
export function startHeldInvite(): void {
  if (IS_TAURI) return;
  if (onAnotherScreen()) {
    releaseInvite();
    return;
  }
  if (!takeFromAddress()) {
    cleanAddress();
    releaseInTime();
  }
  window.addEventListener("popstate", onAddressChange);
}

/** 이 페이지가 뜬 뒤에 온 초대마다 부른다. 돌려주는 것은 그만 듣는 함수다. */
export function onInviteLink(listener: (prefill: JoinPrefill) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
