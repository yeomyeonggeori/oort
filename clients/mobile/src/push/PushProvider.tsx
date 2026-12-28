import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {AppState, type AppStateStatus} from 'react-native';
import {
  addNotificationResponseReceivedListener,
  clearLastNotificationResponse,
  getLastNotificationResponse,
  type NotificationResponse,
} from 'expo-notifications';

import {accountStage} from '../session/accountMove';
import {useSession} from '../session/useSession';
import {getAccessToken, subscribeSession} from '../storage/secureSession';
import {absoluteApiBase} from '../storage/serverBase';
import {registerPushCategories} from './categories';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {
  apnsEnvironment,
  keychainAccessGroup,
  nativeApprovalHandlerAttached,
  nativeQueuedReplyStore,
} from './native';
import {PUSH_ACTION} from './contract';
import {drainQueuedReplies, signedInDrainContext} from './queuedReplies';
import {
  askPushPermission,
  fetchApnsToken,
  handlePushResponse,
  readPushGate,
  type PushGate,
} from './notifications';
import {
  clearPushActionSession,
  publishPushActionSession,
  pushActionSessionAvailable,
  restorePushActionSession,
} from './pushActionSession';
import {mintPushActionToken, type MintedPushActionToken} from './pushActionToken';
import {createPushFetchKeeper} from './pushFetchKeeper';
import {clearPushFetchSession, parkedPushFetchToken, publishPushFetchSession} from './pushFetchSession';
import {mintPushFetchToken} from './pushFetchToken';
import {isPushOptedOut, usePushOptedOut} from './pushOptOut';
import {asPushOwner, notePushBlocked, pushStays, usePushOwner} from './pushOwner';
import {useAppIconBadge} from './appBadge';
import {registeredPushDeviceId, registerWithRetry} from './registration';
import {useDismissSettledApprovalNotifications} from './settledApprovalNotifications';
import {tapArrival, tapResponseKey, type TapArrival} from './tapArrival';

// =============================================================================
// The one place push is switched on (goal RN-N1).
//
// Mounted INSIDE SessionProvider, because every step needs a signed-in
// workspace: the registration is per workspace, and the session the extension
// fetches with is this member's.
//
// On a phone with several sign-ins that member is not always the one on screen
// (#4289): `workspaceId` and `memberId` below name the account this phone's
// notifications belong to (`pushOwner.ts`), and `viewed*` the one being looked
// at. What was registered or parked for the first one is done in its name and
// outlives a move between accounts; taps, replies and the badge are the second
// one's.
//
// ## Everything here logs
//
// The 2026-08-02 audit's §4.3 item 4 asks for exactly this and gives the reason:
// the extension fails OPEN. When anything in this chain is wrong the person
// still gets a notification — just the relay's placeholder, "oort / 새 알림" —
// so "working" and "silently broken" are visually identical. On the simulator
// these lines are visible through `simctl launch --console-pty` (which is how
// gate:session already runs the app); on a device, through Console.app.
//
// The `[push]` prefix is load-bearing: docs/cicd/11-ios-push-device-check.md
// tells whoever runs the device check to grep for it.
// =============================================================================

const LOG = '[push]';

/**
 * 가장 최근의 본문 탭 (#2569). `token` 은 탭마다 새로 서므로, 받는 쪽은 그것
 * 하나로 「이미 처리했는가」를 판정한다.
 */
interface PushArrival {
  token: number;
  arrival: TapArrival;
}

const PushArrivalContext = createContext<PushArrival | null>(null);

/**
 * M3 알림 미리 안내가 읽는 자리 (#2820, ADR-0193 D8).
 *
 * `gate`가 `ask`일 때만 M3이 선다. `ask()`는 사람이 누른 버튼(M3 [계속],
 * 설정 › 알림)만 부른다. 프로바이더 밖(측정 하네스)에서는 늘 `settled`다.
 */
interface PushPrompt {
  gate: PushGate | 'checking';
  ask: () => Promise<void>;
}

const SETTLED_PROMPT: PushPrompt = {gate: 'settled', ask: async () => {}};

const PushPromptContext = createContext<PushPrompt>(SETTLED_PROMPT);

export function usePushPrompt(): PushPrompt {
  return useContext(PushPromptContext);
}

/**
 * 셸이 읽는 자리. 이 프로바이더 밖에서는 언제나 null 이다 — 측정 하네스처럼
 * 알림이 없는 트리에서 부르면 아무 일도 일어나지 않는 것이 맞다.
 */
export function usePushArrival(): PushArrival | null {
  return useContext(PushArrivalContext);
}

export default function PushProvider({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  const {workspaceId: viewedWorkspaceId, member: viewed} = useSession();
  const viewedMemberId = viewed.id;
  const {workspaceId, memberId} = usePushOwner({workspaceId: viewedWorkspaceId, memberId: viewedMemberId});
  const formatMessage = useFormatMessage();
  const categoryFormatRef = useRef(formatMessage);
  const categoriesOwed = useRef(false);
  const refreshCategories = useCallback(async () => {
    categoriesOwed.current = false;
    try {
      await registerPushCategories(categoryFormatRef.current);
      categoriesOwed.current = false;
    } catch (cause) {
      categoriesOwed.current = true;
      console.error(`${LOG} category registration failed`, cause);
    }
  }, []);

  useEffect(() => {
    if (categoryFormatRef.current === formatMessage) return;
    categoryFormatRef.current = formatMessage;
    void refreshCategories();
  }, [formatMessage, refreshCategories]);
  // 사람이 이 폰의 푸시를 껐는가 (프로필 시트의 「푸시 알림」 스위치, #3924). 아래 등록은
  // 이것이 참인 동안 일어나지 않고, 거짓으로 돌아오면 그 변화로 다시 돈다.
  const optedOut = usePushOptedOut(memberId);

  // Held in a ref, not state: nothing renders from these, and re-rendering the
  // whole signed-in tree because a token arrived would be a real cost for no
  // visible change.
  const owesForegroundRetry = useRef(false);
  const usedForegroundRetry = useRef(false);
  const apnsToken = useRef<string | null>(null);

  // ---- 1. Categories and the standing permission --------------------------
  //
  // ## This provider never ASKS (#2820, ADR-0193 D8)
  //
  // It used to call `requestPermissionsAsync` as soon as the session stood, so
  // the one iOS notification prompt the app ever gets appeared with no word of
  // what it was for. Now it only READS the standing answer. The prompt is raised
  // by a person's tap (M3's [계속], or the profile sheet's 알림 row) through
  // `ask` below, and registration follows whenever the answer is `granted`.
  const [gate, setGate] = useState<PushGate | 'checking'>('checking');

  useEffect(() => {
    let cancelled = false;

    (async () => {
      // Categories FIRST. iOS matches a payload's `aps.category` against what is
      // registered at delivery time, so a notification that lands before this
      // resolves shows with no action buttons and cannot be fixed after the
      // fact.
      // A failed registration is retried on the next foreground (#6036).
      await refreshCategories();
      if (cancelled) return;
      const standing = await readPushGate();
      if (cancelled) return;
      console.log(`${LOG} permission=${standing}`);
      setGate(standing);
    })().catch(cause => {
      console.error(`${LOG} permission read failed`, cause);
      // Unknown is not a reason to hold M3 over the app.
      if (!cancelled) setGate('settled');
    });

    // Someone who turned notifications on in iOS Settings and came back should
    // be registered without signing out and in again.
    const subscription = AppState.addEventListener('change', next => {
      if (next !== 'active') return;
      if (categoriesOwed.current) void refreshCategories();
      readPushGate()
        .then(standing => {
          if (cancelled) return;
          // Never re-open M3 on a foreground: `ask` is only what the first read
          // saw. A later read can move toward an answer, not back to a question.
          setGate(current =>
            standing === 'ask' && current !== 'ask' ? current : standing,
          );
        })
        .catch(() => {});
    });

    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [refreshCategories, workspaceId]);

  const ask = useCallback(async () => {
    try {
      const answer = await askPushPermission();
      console.log(`${LOG} permission asked -> ${answer}`);
      setGate(answer);
    } catch (cause) {
      console.error(`${LOG} permission request failed`, cause);
      setGate('settled');
    }
  }, []);

  const prompt = useMemo<PushPrompt>(() => ({gate, ask}), [gate, ask]);

  // ---- 1b. Token and registration, once the answer is `granted` ------------
  //
  // ## 사람이 껐으면 등록하지 않는다 (#3924, ADR-0204 D1)
  //
  // 껐다는 기억(`pushOptOut.ts`)은 앱을 다시 켜도 남는다. 이 가드가 없으면 껐던 폰이 다음
  // 실행에 스스로 등록해 스위치가 꺼져 있는데 알림이 온다. 켜면(기억이 지워지면) 이
  // 효과가 다시 돌아 등록한다 — 사람이 앱을 다시 켜지 않아도.
  const granted = gate === 'granted';
  // 계정 목록의 「알림이 오는 곳」도 이 답을 본다(`session/accounts.ts`).
  useEffect(() => {
    if (gate !== 'checking') notePushBlocked(!granted);
  }, [gate, granted]);

  // 껐다는 것도 이 계정의 선택이라 자리를 쥔다(#4289): 비어 있으면 나중에 더한 계정이 끈 폰에
  // 스스로 등록한다. 장부에 이 자리가 생기기 전에 끈 사람의 것도 여기서 적힌다.
  useEffect(() => {
    if (optedOut) asPushOwner({workspaceId, memberId}).claim();
  }, [workspaceId, memberId, optedOut]);

  useEffect(() => {
    if (!granted || optedOut) return;
    const hand = asPushOwner({workspaceId, memberId});
    let cancelled = false;

    (async () => {
      const env = apnsEnvironment();
      if (!env) {
        // Deliberately fatal for registration rather than guessed. See
        // native.ts: guessing from `__DEV__` is how a production token gets
        // registered as sandbox and every push is dropped with no error.
        console.error(
          `${LOG} MomoAPNSEnvironment missing or unexpanded — refusing to register`,
        );
        return;
      }

      const token = await fetchApnsToken();
      if (!token || cancelled) {
        console.error(`${LOG} no APNs token returned`);
        return;
      }
      apnsToken.current = token;
      console.log(`${LOG} apns token …${token.slice(-8)} env=${env}`);

      const result = await registerWithRetry(
        {workspaceId, apnsToken: token, env, appBuild: null},
        hand.register,
      );
      owesForegroundRetry.current = result.owesForegroundRetry;
      console.log(
        `${LOG} device registration ${result.outcome.kind} after ${result.attempts} attempt(s)`,
      );

      // 등록이 날아가는 사이에 사람이 껐으면 서버가 그 등록을 스위치의 DELETE **뒤에**
      // 받았을 수 있다 — 껐다는 기억이 등록보다 먼저 적히므로(`usePushSwitch`) 여기서 보인다.
      // 되돌리지 않으면 스위치는 꺼져 있고 서버의 토큰은 살아 있다.
      if (result.outcome.kind === 'registered' && isPushOptedOut(memberId)) {
        const deviceId = registeredPushDeviceId();
        if (deviceId !== null) {
          const undone = await hand.revoke(deviceId);
          console.log(`${LOG} registration landed after switch-off -> undo ${undone.kind}`);
        }
      }
    })().catch(cause => console.error(`${LOG} setup failed`, cause));

    return () => {
      cancelled = true;
    };
  }, [workspaceId, memberId, granted, optedOut]);

  // ---- 2. Keep the extension's session fresh ------------------------------
  // What the extension holds is a push-fetch token minted for it (#3121), not
  // this session's access token: see pushFetchToken.ts. The keeper mints when
  // there is none or half its life is gone, and otherwise a session change (the
  // access token rotating every ~15 minutes) is a no-op.
  useEffect(() => {
    const hand = asPushOwner({workspaceId, memberId});
    const keeper = createPushFetchKeeper({
      hasSession: () => getAccessToken() !== null,
      mint: () => mintPushFetchToken(hand.post),
      now: Date.now,
      restore: async () => parkedPushFetchToken(),
      publish: async (fetchToken, minted) => {
        if (!hand.still()) return false;
        const outcome = await publishPushFetchSession({
          baseUrl: absoluteApiBase(),
          workspaceId,
          fetchToken,
          minted,
        });
        if (outcome.kind === 'published') return true;
        // Loud, because from here on every notification shows the placeholder
        // and nothing else reports it.
        console.error(
          `${LOG} extension session NOT published (${outcome.kind}) — notifications will stay as placeholders`,
          outcome.kind === 'failed' ? outcome.reason : keychainAccessGroup(),
        );
        return false;
      },
    });
    const ensure = () => void keeper.ensureFresh(workspaceId);

    ensure();
    const unsubscribe = subscribeSession(ensure);
    return () => {
      unsubscribe();
      keeper.dispose();
    };
  }, [workspaceId, memberId]);

  // 잠금 화면의 승인·거절을 누가 받는지 한 줄로 남긴다 (#3931). 처리기가 안 붙은 빌드에서는
  // JS 가 받으므로 종료·정지 상태의 버튼이 예전처럼 죽는다 — 그 차이가 기기 확인
  // (docs/cicd/11 §3-4)의 첫 질문이다.
  useEffect(() => {
    console.log(
      nativeApprovalHandlerAttached()
        ? `${LOG} approval buttons: native handler attached`
        : `${LOG} approval buttons: native handler NOT attached — JS answers them`,
    );
  }, []);

  // ---- 2b. 잠금 화면 승인의 자격 (#3931, ADR-0204 D6) ---------------------
  //
  // 잠금 화면의 [승인]/[거절]은 이 앱의 JS 가 아니라 네이티브 처리기가 받는다
  // (`modules/momo-push-action-native`). 그 처리기가 쓰는 bearer 는 앱의 access 토큰이
  // 아니라 여기서 받아 폰에 놔 두는 `push_action` 토큰이다 — `pushActionToken.ts`,
  // `pushActionSession.ts`. 위 확장의 토큰과 같은 주기다: 시작 때 받고, 남은 수명이 절반
  // 아래일 때만 다시 받는다. 다른 점 하나: 서버가 세션당 살아 있는 이 토큰을 4개까지만 내줘서
  // (초과 429) 실행마다 새로 받으면 6시간 안의 다섯 번째 실행에서 자격이 끊긴다. 그래서
  // 지난 실행이 놔 둔 것이 아직 살아 있으면(이 사람의 것이고, 이 서버의 것이면) 이어 쓴다.
  //
  // ## 이 폰이 푸시를 받는 동안만 둔다
  //
  // 푸시를 껐거나(프로필 시트의 스위치, #3924) iOS 가 알림을 막았으면 누를 버튼이 올 일이
  // 없다. 그런 폰에 승인을 결정할 수 있는 자격을 남겨 둘 이유가 없어서 지운다 — 이 폰을
  // 해제한 것과 같은 뜻이다. 「아직 모른다」(권한을 읽는 중)는 끈 것이 아니다. 그때 지우면
  // 실행마다 지웠다 다시 받아 위의 상한을 스스로 태운다.
  const actionCredential: 'wanted' | 'unwanted' | 'unknown' =
    optedOut || (gate !== 'checking' && !granted)
      ? 'unwanted'
      : granted
        ? 'wanted'
        : 'unknown';

  useEffect(() => {
    if (actionCredential === 'unwanted') {
      void clearPushActionSession();
      return;
    }
    if (actionCredential === 'unknown') return;
    // 놓을 곳이 없는 빌드(앱 전용 그룹을 말하지 못한다)는 받지도 않는다. 서버는 세션 계열당 살아
    // 있는 토큰을 4개까지만 내주는데(초과 429), 놓지 못할 토큰이 그 칸을 시작할 때마다 태운다.
    if (!pushActionSessionAvailable()) {
      console.warn(
        `${LOG} lock-screen approval credential not requested (this build names no app-only keychain group)`,
      );
      return;
    }

    const baseUrl = absoluteApiBase();
    const hand = asPushOwner({workspaceId, memberId});
    const keeper = createPushFetchKeeper<MintedPushActionToken>({
      hasSession: () => getAccessToken() !== null,
      mint: mintPushActionToken.bind(null, hand.post),
      now: Date.now,
      restore: () => restorePushActionSession({baseUrl, workspaceId, memberId}),
      publish: async (token, minted) => {
        if (!hand.still()) return false;
        const outcome = await publishPushActionSession({
          baseUrl,
          workspaceId,
          memberId,
          token,
          expiresAtMs: minted.expiresAtMs,
          ttlSeconds: minted.ttlSeconds,
        });
        if (outcome.kind === 'published') {
          // 기기 확인(docs/cicd/11 §3-4)이 grep 하는 줄. 토큰은 적지 않는다 — 남은 분만. (날짜로
          // 바꾸지 않는다: 서버가 터무니없는 값을 주면 `toISOString()` 이 던져 등록이 끊긴다.)
          console.log(
            `${LOG} lock-screen approval credential stored (valid ${Math.round(
              (minted.expiresAtMs - Date.now()) / 60_000,
            )} min)`,
          );
          return true;
        }
        // 시끄럽게: 이 자격이 없으면 잠금 화면 버튼은 「…하지 못했어요 / 눌러서 앱에서 마무리해 주세요」라고만 말하고,
        // 사람에게는 서버 문제처럼 보인다.
        console.error(
          `${LOG} lock-screen approval credential NOT stored (${outcome.kind}) — 승인/거절 will ask to finish in the app`,
          outcome.kind === 'failed' ? outcome.reason : keychainAccessGroup(),
        );
        return false;
      },
    });
    const ensure = () => void keeper.ensureFresh(workspaceId);

    ensure();
    const unsubscribe = subscribeSession(ensure);
    return () => {
      unsubscribe();
      keeper.dispose();
    };
  }, [workspaceId, memberId, actionCredential]);

  // ---- 3. The one foreground retry ----------------------------------------
  useEffect(() => {
    const onChange = (next: AppStateStatus) => {
      if (next !== 'active') return;
      if (!owesForegroundRetry.current || usedForegroundRetry.current) return;
      // 등록이 실패한 채 사람이 껐다면 이 빚은 접는다 — 포그라운드로 돌아오는 것이
      // 껐던 폰을 다시 등록하는 길이 되면 안 된다 (#3924).
      if (isPushOptedOut(memberId)) {
        owesForegroundRetry.current = false;
        return;
      }
      const token = apnsToken.current;
      const env = apnsEnvironment();
      if (!token || !env) return;

      usedForegroundRetry.current = true;
      owesForegroundRetry.current = false;
      void registerWithRetry(
        {workspaceId, apnsToken: token, env, appBuild: null},
        asPushOwner({workspaceId, memberId}).register,
      ).then(result =>
        console.log(`${LOG} foreground retry ${result.outcome.kind}`),
      );
    };

    const subscription = AppState.addEventListener('change', onChange);
    return () => subscription.remove();
  }, [workspaceId, memberId]);

  // ---- 3b. 잠금 화면 답장의 보관 목록 (#6036) ------------------------------
  //
  // iOS 에서 잠금 화면의 [답장]은 네이티브 처리기가 받아 앱 전용 키체인에 남긴다(`queuedReplies.ts` 머리말).
  // 보내기는 사람의 세션을 가진 여기서 한다: 로그인한 트리가 서자마자, 앱이 앞으로 돌아올 때마다, 그리고 뒤에서
  // 살아 있는 JS 가 답장 응답을 들었을 때(아래 리스너). 비우기는 한 번에 하나만 돈다.
  const formatMessageRef = useRef(formatMessage);
  formatMessageRef.current = formatMessage;
  const drainReplies = useCallback(() => {
    const format = formatMessageRef.current;
    void drainQueuedReplies(
      signedInDrainContext(viewedWorkspaceId, viewedMemberId, {
        drafted: format('mobile.pushReply.drafted'),
        notSentTitle: format('mobile.pushReply.notSentTitle'),
        notSentBody: format('mobile.pushReply.notSentBody'),
      }),
    );
  }, [viewedWorkspaceId, viewedMemberId]);

  useEffect(() => {
    drainReplies();
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'active') drainReplies();
    });
    return () => subscription.remove();
  }, [drainReplies]);

  // ---- 4. Notification actions, and where a body tap goes -----------------
  //
  // ## 본문 탭은 세 길로 온다 (#2569)
  //
  //   백그라운드   앱이 살아 있다. 네이티브가 응답을 내보내고 아래 리스너가 받는다.
  //   포그라운드   같은 리스너다. 알림 센터를 내려 지난 알림을 누른 경우이고, 그때
  //                화면에는 이미 무언가 열려 있다 — 여는 쪽(`openFromNotification`)이
  //                그것을 걷는다.
  //   종료         탭이 앱을 **띄웠다.** 리스너는 세션이 복원된 뒤에야 붙으므로 그
  //                이벤트는 이미 지나갔다. expo 의 `EmitterModule` 이 마지막 응답을
  //                들고 있다(`getLastNotificationResponse`) — 그것만이 그 탭을 본다.
  //                조인 링크의 `getInitialURL()` 과 같은 구멍, 같은 답이다.
  //
  // 리스너를 **먼저** 붙이고 마지막 응답을 읽는다. 반대로 두면 그 사이에 온 탭은
  // 두 길 어디에도 없다. 두 길이 같은 탭을 두 번 들고 오면 `seen` 이 하나로 접는다.
  //
  // 마지막 응답에서는 **본문 탭만** 받는다(`tapArrival` 이 나머지를 null 로
  // 돌린다). 승인·거절·답장은 누른 그 순간의 행동이다 — 로그아웃 뒤 다시
  // 로그인해 이 프로바이더가 새로 붙을 때 잠금 화면의 승인을 되풀이하면 안 된다.
  const [arrival, setArrival] = useState<PushArrival | null>(null);
  const seen = useRef(new Set<string>());
  const nextToken = useRef(0);

  const deliverTap = useCallback(
    (response: NotificationResponse) => {
      const next = tapArrival(response, viewedWorkspaceId);
      if (next === null) return;
      const key = tapResponseKey(response);
      if (seen.current.has(key)) return;
      seen.current.add(key);
      // 들었으면 비운다. 남겨 두면 로그아웃·재로그인으로 이 트리가 다시 붙을 때
      // 이미 착지한 탭이 한 번 더 온다. 비우지 **못해도** 착지는 한다 — 비우기는
      // 위생이지 이 탭의 조건이 아니다.
      try {
        clearLastNotificationResponse();
      } catch (cause) {
        console.warn(`${LOG} could not clear the last notification response`, cause);
      }
      nextToken.current += 1;
      console.log(
        `${LOG} tap -> ${next.kind === 'target' ? 'open' : next.reason}`,
      );
      setArrival({token: nextToken.current, arrival: next});
    },
    [viewedWorkspaceId],
  );

  useEffect(() => {
    const subscription = addNotificationResponseReceivedListener(response => {
      deliverTap(response);
      // 처리기가 이 답장을 목록에 남겼을 수 있다(같은 응답을 먼저 받는다). 보내기는 목록에서 한 번만 — 남기지
      // 못한 응답은 `handlePushResponse` 가 직접 보낸다(`nativeReplyOutcome`).
      if (
        response.actionIdentifier === PUSH_ACTION.quickReply &&
        nativeQueuedReplyStore() !== null
      ) {
        drainReplies();
      }
      void handlePushResponse(response, {signedInWorkspaceId: viewedWorkspaceId})
        .then(result => {
          // 원장이 이미 다른 답을 들고 있었으면 그 사실까지 남긴다 (2R H5).
          // 사용자 고지는 아직 없다 — 이 콜백에는 화면이 없다(이탈 보고 참조).
          const resultTrace =
            result.kind === 'decided' && result.record === 'settled'
              ? `settled(recordedApproved=${String(result.recordedApproved)})`
              : result.kind;
          console.log(`${LOG} action ${response.actionIdentifier} -> ${resultTrace}`);
        })
        .catch(cause => console.error(`${LOG} action failed`, cause));
    });

    let launchedBy: NotificationResponse | null = null;
    try {
      launchedBy = getLastNotificationResponse();
    } catch (cause) {
      // 모듈이 없는 빌드에서는 이 길 자체가 없다. 백그라운드·포그라운드 탭은
      // 위 리스너가 여전히 받는다.
      console.warn(`${LOG} last notification response unavailable`, cause);
    }
    if (launchedBy) deliverTap(launchedBy);

    return () => subscription.remove();
  }, [viewedWorkspaceId, deliverTap, drainReplies]);

  // 다른 곳에서 결정된 승인의 알림을 걷는다(#3926). 앱 안 결정과 알림 버튼은 결정을
  // 보낸 자리에서 직접 걷고, 이 훅은 남이 한 결정을 대기 승인 목록에서 알아챈다.
  useDismissSettledApprovalNotifications(viewedWorkspaceId);

  // ---- 5. Sign-out ---------------------------------------------------------
  useEffect(
    () => () => {
      // 다른 계정으로 옮겨 가는 것은 나가는 것이 아니고, 이 계정이 나가도 알림이 다른 계정의
      // 것이면 여기 놓인 것도 그 계정의 것이다 (#4289).
      if (pushStays(viewedMemberId, accountStage().down)) return;
      // Runs when the signed-in tree unmounts. Without it a signed-out phone
      // keeps resolving notification bodies with the previous member's token
      // until the server revokes it — the extension never hears about sign-out.
      void clearPushFetchSession();
      // 잠금 화면 승인의 자격도 같은 이유로 — 로그아웃한 폰이 앞 사람 이름으로 승인을
      // 결정하게 두지 않는다 (#3931).
      void clearPushActionSession();
    },
    [viewedMemberId],
  );

  // ---- 6. The app icon badge (#2670) ---------------------------------------
  // The relay's number on every push, brought back to the server's unread total
  // whenever a read lands or the app returns — and cleared at 0 and on
  // sign-out. The rules and the one number it may use are in `appBadge.ts`.
  useAppIconBadge(viewedWorkspaceId);

  return (
    <PushPromptContext.Provider value={prompt}>
      <PushArrivalContext.Provider value={arrival}>
        {children}
      </PushArrivalContext.Provider>
    </PushPromptContext.Provider>
  );
}
