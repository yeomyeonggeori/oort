import { clearDurableForCurrentAccount } from "@/features/onboarding/durableSlot";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { BOOT_RESTORE_BUDGET_MS } from "@/app/boot";
import { SessionVisibilityContext, SignedOutContext } from "./signedOutContext";
import { currentQueryClient } from "@/app/queryClient";
import { rowOf } from "@momo/core/lib/accountSet";
import {
  listChannels,
  logout,
  restoreSession,
  type LoginResponse,
  type LogoutOptions,
  type Member,
} from "@momo/core/lib/api";
import {
  clearSession,
  ensureSlotStoreReady,
  getAccountLedger,
  getAuthExpired,
  getCurrentSlot,
  hasPersistedSession,
  replacePersistedMember,
  subscribeSession,
  subscribeSignedElsewhere,
} from "@/lib/session";
import { channelsQueryKey } from "@/features/workspace/useWorkspace";
import {
  clearRevertSession,
  completeWorkspaceSwitch,
  dismissWorkspaceSwitchError,
  failWorkspaceSwitch,
  getWorkspaceSwitchState,
  isActiveWorkspaceSwitchTarget,
  isCurrentSwitchRequest,
  peekAddedWorkspaceSession,
  peekRevertSession,
  useWorkspaceSwitch,
} from "@/app/workspaceSwitch";
import {
  sessionRestoreHeld,
  subscribeSessionRestoreHold,
} from "@/features/auth/onboardingSessionHold";
import {
  closeDraftsForSignOut,
  openDraftsForSignIn,
} from "@/features/chat/draftStore";
import { clearAllAttachmentTrays } from "@/features/attachments/draftStore";
import {
  clearSessionNotices,
  markBootUnreachableNotice,
  markSessionExpiredNotice,
} from "@/lib/sessionNotice";
import { releaseInvite } from "@/features/auth/heldInvite";
import { clearEntryDrafts } from "@/lib/entryDrafts";
import { clearDownloadHistory } from "@/features/downloads/downloadsStore";
import { clearAllFirstMentionRecords } from "@/features/hostedAgents/firstMentionStore";
import { clearApprovalAvatarPreviews } from "@/features/timeline/useApprovalAvatarPreview";
import type { RealtimeHandle, RealtimeStatus } from "@/lib/realtime";

/**
 * Everything a route needs from the signed-in session. The realtime handle is
 * owned by the shell (one rail per session), not by a route, so switching
 * channels or opening settings never tears the connection down.
 */
export interface SessionContextValue {
  session: LoginResponse;
  workspaceId: string;
  realtime: RealtimeHandle | null;
  connStatus: RealtimeStatus;
  logout: (options?: SignOutOptions) => void;
  /** Apply a server-confirmed self member. Never call this before the write lands. */
  replaceSessionMember: (member: Member) => void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export const SessionProvider = SessionContext.Provider;

/**
 * 로그아웃이 서버 폐기 직전에 할 일(#2764 허들 나가기). 코어 `logout()`은 로컬 인증을 먼저 지우므로, 서버에 보낼 요청은
 * 떠나는 토큰과 그 서버를 받는 `beforeRevoke` 창에서만 닿는다.
 */
export type SignOutOptions = Pick<LogoutOptions, "beforeRevoke">;

/** 세션 공급자 밖(셸 없이 그린 시험 등)에서는 `null`이다. */
export function useOptionalSession(): SessionContextValue | null {
  return useContext(SessionContext);
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used inside SessionProvider");
  return value;
}

// ---- session lifecycle (M9) -------------------------------------------------

/**
 * `restoring` only ever appears when there is something stored to resume, so a
 * first-time visitor sees the login form immediately rather than a flash of a
 * placeholder followed by the same form.
 */
export type SessionRestoreStatus = "restoring" | "anonymous" | "signed-in";

export interface SessionLifecycle {
  status: SessionRestoreStatus;
  session: LoginResponse | null;
  signIn: (session: LoginResponse) => void;
  signOut: (options?: SignOutOptions) => void;
  replaceSessionMember: (member: Member) => void;
}

/**
 * Owns sign-in, resume-after-reload and sign-out for the whole app (M9).
 *
 * A reload keeps only the refresh token (the access token is memory-only by
 * design), so resuming is one rotation against the server rather than a local
 * "am I still logged in" guess. Sign-out flips the UI back to the login form
 * synchronously while `logout()` wipes local state and revokes server-side.
 */
export function useRestoredSession(): SessionLifecycle {
  const switchState = useWorkspaceSwitch();
  const signedOut = useContext(SignedOutContext);
  const reportSignedIn = useContext(SessionVisibilityContext);
  const [session, setSession] = useState<LoginResponse | null>(() => {
    if (getWorkspaceSwitchState().phase === "switching") return null;
    return peekRevertSession(getCurrentSlot());
  });
  const [status, setStatus] = useState<SessionRestoreStatus>(() => {
    if (getWorkspaceSwitchState().phase === "switching") return "restoring";
    if (peekRevertSession(getCurrentSlot()) !== null) return "signed-in";
    if (signedOut) return "anonymous";
    return hasPersistedSession() ? "restoring" : "anonymous";
  });
  useLayoutEffect(() => {
    reportSignedIn?.(status === "signed-in");
  }, [reportSignedIn, status]);

  // DESK-1: whether there is something to resume is a LIVE question, not a
  // one-shot read. Boot no longer blocks the first paint on the desktop keychain
  // (main.tsx), so the answer can arrive after this hook has already mounted and
  // said "anonymous" — `hydrate()` notifies the session store when it does.
  const resumable = useSyncExternalStore(subscribeSession, hasPersistedSession);
  const restoreHeld = useSyncExternalStore(
    subscribeSessionRestoreHold,
    sessionRestoreHeld
  );

  // One resume attempt per app lifetime. Without this the effect would re-fire
  // on the store notification that a fresh sign-in emits, and rotate a token
  // that was issued one millisecond ago.
  const attempted = useRef(
    signedOut ||
      getWorkspaceSwitchState().phase === "switching" ||
      peekRevertSession(getCurrentSlot()) !== null
  );
  // Counts sign-ins on this screen. A restore that answers after the person
  // signed in (the boot budget opened the login screen meanwhile) leaves the
  // newer sign-in's screen alone (ADR-0227 I-2, #6176).
  const signIns = useRef(0);
  // 전환의 복원(⑥ · ⑦)을 시작했고 아직 끝을 보지 않았다(#7173 착지 효과가 읽는다).
  const switchRestoring = useRef(false);

  // 워크스페이스 전환 중(ADR-0227 D4 · #6657): 부팅 2.5초 예산 대신 새 칸의 접근 토큰
  // 복원(⑥)과 첫 내용(⑦ 레일 아래 채널 목록) 응답까지 기다린다. ⑥이 실패하면 앞 워크스페이스로
  // 되돌리고, ⑦이 실패하면 새 워크스페이스에 남아 기존 연결 · 불러오기 실패 표시를 쓴다.
  const switchRequestId =
    switchState.phase === "switching" ? switchState.requestId : null;
  const switchTargetSlot =
    switchState.phase === "switching" ? switchState.targetSlot : null;

  useEffect(() => {
    if (switchRequestId === null || switchTargetSlot === null) return;
    let cancelled = false;
    attempted.current = true;
    setSession(null);
    setStatus("restoring");
    switchRestoring.current = true;
    void (async () => {
      // 「워크스페이스 추가」가 방금 받은 로그인으로 시작한 전환(#6849): 그 토큰이 이미 이 칸에 들어 있어
      // 회전을 한 번 더 하지 않는다. 첫 내용(⑦)은 다른 전환과 같이 기다린다.
      let restored: LoginResponse | null = peekAddedWorkspaceSession(
        switchRequestId,
        switchTargetSlot
      );
      try {
        if (!restored) await ensureSlotStoreReady(switchTargetSlot);
        if (cancelled || !isCurrentSwitchRequest(switchRequestId)) return;
        restored ??= await restoreSession();
        if (cancelled || !isCurrentSwitchRequest(switchRequestId)) return;
        if (!restored) {
          failWorkspaceSwitch(switchRequestId);
          return;
        }
      } catch {
        if (!cancelled && isCurrentSwitchRequest(switchRequestId)) {
          failWorkspaceSwitch(switchRequestId);
        }
        return;
      }

      try {
        await currentQueryClient().fetchQuery({
          queryKey: channelsQueryKey(restored.member.workspaceId),
          queryFn: () => listChannels(restored!.member.workspaceId),
          retry: false,
        });
      } catch {
        if (cancelled || !isCurrentSwitchRequest(switchRequestId)) return;
        if (
          getAuthExpired() ||
          rowOf(getAccountLedger(), switchTargetSlot)?.state === "reauth"
        ) {
          failWorkspaceSwitch(switchRequestId, "reauth");
          return;
        }
      }
      if (cancelled || !isCurrentSwitchRequest(switchRequestId)) return;

      openDraftsForSignIn(restored.member.id, switchTargetSlot);
      clearSessionNotices();
      clearApprovalAvatarPreviews();
      completeWorkspaceSwitch(switchRequestId);
      setSession(restored);
      setStatus("signed-in");
    })();
    return () => {
      cancelled = true;
    };
  }, [switchRequestId, switchTargetSlot]);

  // 전환이 세션 없이 끝났는데 돌아갈 칸도 없으면(레일 메뉴의 로그아웃이 앞 칸을 지운 뒤 실패 · 느림 취소, #7173) 「복원 중」에
  // 머물지 않고 로그인 화면으로 간다. 저장된 로그인이 남았으면 부팅과 같은 「서버에 닿지 못했어요 · 다시 시도」를 말한다.
  useEffect(() => {
    if (switchState.phase !== "idle" || !switchRestoring.current) return;
    switchRestoring.current = false;
    if (session !== null || peekRevertSession(getCurrentSlot()) !== null) return;
    if (hasPersistedSession()) markBootUnreachableNotice();
    setStatus("anonymous");
  }, [switchState.phase, switchState.revertSeq, session]);

  // 실패 · 취소 복귀로 돌아온 앞 세션을 한 번 적용하고 소비한다.
  useEffect(() => {
    if (switchState.phase !== "idle") return;
    const slot = getCurrentSlot();
    const reverted = peekRevertSession(slot);
    if (!reverted) return;
    clearRevertSession(slot);
    attempted.current = true;
    openDraftsForSignIn(reverted.member.id, slot);
    setSession(reverted);
    setStatus("signed-in");
  }, [switchState.phase, switchState.revertSeq]);

  useEffect(() => {
    // Join applyLogin persists before S3 calls onLoggedIn. Without this hold
    // App enters restoring and unmounts ConnectPage (capture 30000ms timeout
    // on onboarding-profile, CAPTURE_PORT=8641).
    //
    // A leaked hold is inert for the rest of this page lifetime: signIn claims
    // `attempted.current` first (below), so this effect cannot start a restore
    // after onLoggedIn. Measured in design-review #2088 R1 (sabotage S5:
    // deleting the S3 release left 38/38 green). S3 still releases on every
    // exit and on unmount so the next edit cannot inherit a stuck hold.
    if (
      attempted.current ||
      !resumable ||
      restoreHeld ||
      switchState.phase === "switching"
    ) {
      return;
    }
    attempted.current = true;
    let cancelled = false;
    let settled = false;
    setStatus("restoring");
    // 「복원 중」을 풀고 로그인 화면으로 넘기는 한 줄: 시간 예산과 아래 정리가 함께 쓴다.
    const leaveRestoring = () => setStatus("anonymous");

    // DESK-1: the screen is not allowed to wait for this. `restoreSession()` is
    // one `/v1/auth/refresh` rotation bounded only by REQUEST_TIMEOUT_MS
    // (15 000 ms), and against an unreachable or unresolvable host it spends
    // every one of them — which is the second half of the ~30 s the packaged app
    // was showing. When the budget elapses the connect screen takes over; the
    // rotation is NOT cancelled, so one that lands late still signs the person
    // in rather than making them retype a password they never needed to.
    const release = setTimeout(() => {
      if (cancelled || settled) return;
      leaveRestoring();
      // 저장된 로그인은 그대로인데 시간 예산이 지났다: 로그인 화면이 그 사실을 말한다(#5221). 늦게 닿으면 아래에서 걷힌다.
      markBootUnreachableNotice();
    }, BOOT_RESTORE_BUDGET_MS);

    const slotAtStart = getCurrentSlot();
    const signInsAtStart = signIns.current;
    restoreSession()
      .then((restored) => {
        settled = true;
        if (cancelled || signIns.current !== signInsAtStart) return;
        // 이 칸의 초안 쓰기를 열고 작성자를 복원된 사람으로 든다(#5799 · #6368). 그 칸 안에서 다른 사람이 남긴 것만 지운다.
        if (restored) openDraftsForSignIn(restored.member.id, slotAtStart);
        setSession(restored);
        setStatus(restored ? "signed-in" : "anonymous");
        // 응답이 없어 복원하지 못했다면 자격은 그대로 남아 있다(위 `restoreSession`). 죽은 토큰이면 이미 지워졌다.
        if (restored || !hasPersistedSession()) clearSessionNotices();
        else markBootUnreachableNotice();
      })
      .catch(() => {
        // restoreSession already wiped local state on a dead token; anything
        // left here is a transport failure, and the login form is the honest
        // next step rather than an indefinite placeholder.
        settled = true;
        if (!cancelled && signIns.current === signInsAtStart) setStatus("anonymous");
      })
      .finally(() => clearTimeout(release));

    return () => {
      cancelled = true;
      clearTimeout(release);
      // 끝나지 못한 시도가 버려지면 화면도 함께 풀린다(#5244). 죽은 토큰이라 `restoreSession()`이 저장된 로그인을 지우면 `resumable`이 꺼지고,
      // 이 정리가 `.then`도 시간 예산 타이머도 걷는다. 실서버의 401은 코어가 지우기 직전에 세우는 `markAuthExpired()`와 아래 만료 효과가
      // 먼저 화면을 넘기지만, 신호 없이 지우고 null을 주는 복원(`restoreSession()` 문서 그대로)은 이 한 줄이 없으면 아무도 풀지 않는
      // 「복원 중」이 된다. 끝난 시도(`settled`)의 상태는 `.then`·`.catch`가 이미 정했으니 건드리지 않는다.
      if (!settled) leaveRestoring();
    };
  }, [resumable, restoreHeld, switchState.phase]);

  // 다른 탭에서 나가거나 들어온 것도 계정 경계다: 이 탭이 들고 있던 초대를 놓는다(ADR-0243 D9). 만료는 여기로 오지 않는다.
  useEffect(() => subscribeSignedElsewhere(() => releaseInvite()), []);

  // A 401 that survived a rotation means the refresh token is gone for good.
  // Returning to the login form is the honest response; leaving the shell up to
  // fail every request one surface at a time is not.
  const expired = useSyncExternalStore(subscribeSession, getAuthExpired);
  useEffect(() => {
    if (!expired || isActiveWorkspaceSwitchTarget(getCurrentSlot())) return;
    const slot = getCurrentSlot();
    // 비우면 `authExpired`도 같이 꺼지므로 로그인 화면이 말할 사실은 **비우기 전에** 남긴다(#5221).
    markSessionExpiredNotice();
    clearSession();
    clearApprovalAvatarPreviews(); // 본인 전용 사진: 계정 경계를 넘어 남지 않게.
    clearDownloadHistory(); // 받은 파일의 이름도 다음 사람에게 남지 않게(디스크의 파일은 그대로).
    clearEntryDrafts(); // 알림 클릭이 걷어 간 대화상자의 입력도: 같은 페이지에서 다음 사람이 이어 들어와도 보이지 않게(#5058).
    clearAllAttachmentTrays(slot); // 올리던 첨부(메모리)도: 같은 페이지에서 다음 사람이 같은 대화를 열어도 앞 사람의 파일이 보이지 않게(#5799).
    setSession(null);
    setStatus("anonymous");
  }, [expired]);

  const signIn = useCallback((next: LoginResponse) => {
    // Claim the one resume attempt BEFORE the store notification lands.
    //
    // The guard above stops the effect from firing twice; it does not stop it
    // from firing the FIRST time on a fresh sign-in. Booting without a session
    // leaves `resumable` false, so nothing is claimed — and then `login()`
    // writes the session, the store notifies, `resumable` flips true, and the
    // effect rotates the refresh token that was issued a millisecond earlier.
    //
    // That rotation is not free. Refresh tokens are single-use (api.ts's own
    // comment: "a second concurrent call would present an already-revoked token
    // and end the session"), so signing in was opening a window where a second
    // tab could kill the session it had just created. It also made every login
    // pay a round trip whose only possible outcome is the state we already had.
    //
    // Found by a capture-harness failure: the harness stubs `/v1/auth/login` but
    // not `/v1/auth/refresh`, so this hidden rotation escaped to a real backend,
    // came back 401, and bounced the app to the login card mid-run.
    attempted.current = true;
    signIns.current += 1;
    openDraftsForSignIn(next.member.id, getCurrentSlot()); // 로그아웃이 닫은 이 칸의 초안 저장소를 이 사람에게 다시 연다. 그 칸의 다른 사람 것만 지운다(#5799 · #6368).
    clearSessionNotices();
    clearApprovalAvatarPreviews();
    setSession(next);
    setStatus("signed-in");
  }, []);

  const replaceSessionMember = useCallback((member: Member) => {
    replacePersistedMember(member);
    setSession((current) =>
      current === null ? null : { ...current, member }
    );
  }, []);

  const signOut = useCallback((options?: SignOutOptions) => {
    const slot = getCurrentSlot();
    // Fire and forget on purpose: the local wipe inside logout() is synchronous
    // and unconditional, so the user is out of the session before the network
    // call resolves, and a failed revoke cannot pin them inside the app.
    clearDurableForCurrentAccount(); // 세션이 지워지기 전에: 계정 꼬리가 필요하다(#3696).
    clearSessionNotices(); // 직접 나간 사람에게 만료·서버 안내는 맞지 않는다.
    dismissWorkspaceSwitchError();
    // 초안도 함께 지운다 (U4-f · ADR-0227 D5 · #6368). 이 칸의 쓰다 만 글만 지우고 그 칸의 다음 로그인까지 닫는다(#5799):
    // 열려 있던 입력창은 이 함수가 끝난 **뒤에** 내려가며 마지막 글을 다시 남기려 한다. 세션을 비우기 전에 닫고, 다른 칸은 건드리지 않는다.
    closeDraftsForSignOut(slot);
    void logout(options);
    clearAllFirstMentionRecords(slot);
    clearApprovalAvatarPreviews();
    clearDownloadHistory(); // 받은 파일의 이름은 이 기기에서 이 사람의 흔적이다(#4587).
    // 알림 클릭이 걷어 간 대화상자의 입력(`lib/entryDrafts.ts`)도 같은 이유로 지운다 — 메모리에만 있지만, 같은 페이지에서 같은
    // 워크스페이스로 다른 사람이 이어 들어오면 앞 사람의 검색어·상태 문구가 그 사람의 대화상자에 나타난다(#5058).
    clearEntryDrafts();
    releaseInvite(); // 앞 사람이 이 탭에서 연 초대도(ADR-0243 D9). 만료는 지우지 않는다: 같은 사람이 이어서 참여한다.
    clearAllAttachmentTrays(slot); // 이 칸의 올리던 첨부만 비운다(#5799 · #6368).
    setSession(null);
    setStatus("anonymous");
  }, []);

  return { status, session, signIn, signOut, replaceSessionMember };
}
