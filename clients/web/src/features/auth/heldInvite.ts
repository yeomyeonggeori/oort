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

// 초대는 주소에서 바로 지우고 이 페이지의 메모리에만 둔다. 새로 고침 뒤에는 링크를 다시 열어야 한다.
const KEY = "momo.join.invite.v1";

/** 초대가 온 때부터 센다. */
export const INVITE_HOLD_MS = 30 * 60_000;

interface HeldInvite {
  code: string;
  until: number;
}

let memory: HeldInvite | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<(prefill: JoinPrefill) => void>();

function heldInvite(): HeldInvite | null {
  const held = memory;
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
  memory = { code, until: Date.now() + INVITE_HOLD_MS };
  releaseInTime();
}

/** 들고 있던 초대를 지운다. `code`를 주면 그 초대일 때만 지운다(그 사이 다른 초대가 왔으면 그것은 남는다). */
export function releaseInvite(code?: string): void {
  if (code !== undefined && heldInvite()?.code !== code) return;
  clearTimeout(timer);
  memory = null;
}

function clearLegacyInvite() {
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
  clearLegacyInvite();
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
