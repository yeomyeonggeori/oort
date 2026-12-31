import { JoinConsent, type JoinPrompt } from "@/features/aiConsent/TeamConsent";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from "react";
import { ArrowLeft, FlaskConical } from "lucide-react";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import {
  ApiError,
  changeMyDisplayName,
  joinWithInvite,
  login,
  type JoinResponse,
  type LoginResponse,
  type Member,
} from "@momo/core/lib/api";
import {
  API_BASE_DEFAULT,
  CONFIGURED_WORKSPACE,
  DEV_EMAIL,
  DEV_PASSWORD,
  IS_TAURI,
  TEST_PREFILL_ACTIVE,
} from "@/lib/env";
import {
  absoluteApiBase,
  getServerBase,
  normalizeServerUrl,
  requiresServerUrl,
  setServerBase,
} from "@/lib/serverBase";
import { addAccount, type AddAccountResult } from "@/lib/session";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { SecretInput } from "@/design/ui/secret-input";
import { LanguageChip } from "@/i18n/LanguageChip";
import { PasswordHelpScreen } from "@/features/recovery/PasswordHelpScreen";
import { InlineBanner } from "@/features/common/States";
import {
  recordFirstRunPending,
  recordFreshSignupFirstRun,
  recordLoginFirstRun,
} from "@/features/welcome/freshSignupFirstRun";
import { titlebarDragProps } from "@/app/sidebarPane";
import { UpdateNotice } from "@/features/updates/UpdateNotice";
import { failureMessageText, type FailureMessage } from "@momo/core/features/auth/failureMessage";
import { onboardingDots } from "@momo/core/features/onboarding/guide";
import { PASSWORD_HELP_EXPRESSION } from "@momo/core/features/auth/passwordHelp";
import { OnboardingDots } from "@/features/onboarding/guide/OnboardingDots";
import {
  ONBOARDING_ACTION_CLASS,
  ONBOARDING_FIELD_CLASS,
  OnboardingColumn,
} from "@/features/onboarding/guide/OnboardingFrame";
import { useDiscovery } from "./discovery";
import { OnboardingSlideTransition } from "./OnboardingSlideTransition";
import {
  initialOnboarding,
  transitionFor,
  type OnboardingStep,
  type OnboardingTransitionDirection,
  type OnboardingTransitionEffect,
} from "./onboardingFlow";
import { readRecentServers, rememberRecentServer } from "./recentServers";
import { RememberEmailToggle } from "./RememberEmailToggle";
import { createWebRememberedLogin } from "./rememberedLogin";
import { useJoinPrefill } from "./useJoinPrefill";
import {
  joinFailureCopy,
  signInFailureCopy,
  type ConnectFailure,
} from "@momo/core/features/auth/connectModel";
import {
  displayNameFieldError,
  displayNameSaveMessage,
} from "@momo/core/features/settings/model";
import {
  holdSessionRestore,
  releaseSessionRestore,
} from "./onboardingSessionHold";
import { classifyEntry } from "./entryInput";
import { claimHandoff, navigateTo, rememberServerBeforeClaim } from "./claimHandoff";
import { holdInvite, pageInvite, releaseInvite } from "./heldInvite";
import { connectGuide, formatConnectGuide } from "./connectGuide";
import { LoginNoticeRow, OnboardingFieldBlock, ServerChip } from "./connectParts";
import { LOGIN_OTHER_WORKSPACE_LABEL_KEY, LOGIN_WORKSPACE_ID_LABEL_KEY } from "./loginWorkspaceEntry";
import { EntryMenu } from "./scene/EntryMenu";
import { EntryGuide, EntryScene } from "./scene/EntryScene";
import { WelcomeStep } from "./WelcomeStep";

// Reading this as: the first screen of oort on web+Tauri, density 3/10, motion 3/10.
//
// 로그인 전 온보딩 2.0 (ADR-0193 D7·D10·D11).
//   D0 welcome  (#2808) 한 칸이 팀 주소·초대 링크·claim 링크를 가른다
//   D1 sign-in  (#2809) 서버 칩 + 이메일 + 비밀번호. 필수 입력 화면 1
//   D1′ join    (#2810) 링크가 채운 서버·코드 + 이메일 + 새 비밀번호 + 표시 이름
// 옛 S0·S1(gateway)·S2(account)·S3(profile) 네 화면을 이 셋으로 합쳤다.
// 셋과 비밀번호 찾기는 한 장면(`scene/EntryScene`, #8155) 안에서 오른쪽 열만 바뀐다. 코메토는 장면에 하나이고,
// 상태에 따라 표정만 바뀐다.

type Focus = "entry" | "email" | "password" | "workspace" | "profile-name" | "submit" | "forgot-link";

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function readOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}

function readInitialStep(): OnboardingStep {
  if (typeof window === "undefined") return "welcome";
  return initialOnboarding({
    hasStoredServer: getServerBase() !== null,
    hasInvitePrefill: pageInvite() !== null,
  });
}

/** 이 페이지를 낸 서버인가. 이 탭이 들고 있는 초대(`heldInvite.ts`)는 이 서버의 것뿐이다. */
function isThisPage(base: string): boolean {
  return base === "" || base === window.location.origin;
}

function pageHost(): string {
  return typeof window === "undefined" ? "" : window.location.host;
}

export interface ConnectPageReauth {
  readonly serverBase: string;
  readonly workspaceId: string;
  /** 이 기기 장부의 워크스페이스 이름(ADR-0227 D1). 칸은 이것을 보이고, 서버에는 `workspaceId`를 보낸다. */
  readonly workspaceName?: string;
  readonly onCancel: () => void;
  readonly onCompleted: (
    result: Extract<AddAccountResult, { kind: "added" | "existing" }>
  ) => void;
}

export function ConnectPage({
  onLoggedIn,
  reauth,
  sessionNotice,
  joinConsent,
}: {
  joinConsent?: {prompt: JoinPrompt; onChoice: (recipients: JoinPrompt["recipients"], allowed: boolean) => void};
  onLoggedIn: (session: LoginResponse) => void;
  reauth?: ConnectPageReauth;
  /**
   * 세션 안내(만료 · 서버 안 닿음 · 서버를 바꿔 끝남, `app/SessionNotice`) 자리(#6879). 창 맨 위 고정 띠가 아니라
   * 서버 칩 아래 · 폼 위의 안내 자리 맨 끝에 선다. 이 화면이 `app/`을 읽지 않도록 그린 것을 받는다.
   */
  sessionNotice?: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const requiresServer = requiresServerUrl();
  const reducedMotion = usePrefersReducedMotion();
  const initialStep = useRef<OnboardingStep | null>(null);
  if (initialStep.current === null) {
    initialStep.current = reauth ? "sign-in" : readInitialStep();
  }
  const [step, setStep] = useState<OnboardingStep>(initialStep.current);
  const [direction, setDirection] =
    useState<OnboardingTransitionDirection>("forward");
  const [effect, setEffect] = useState<OnboardingTransitionEffect>("none");
  const [recent, setRecent] = useState(readRecentServers);

  // 이 화면이 향하는 서버. "" = 이 페이지를 낸 서버(웹 같은 출처).
  const [serverUrl, setServerUrl] = useState(
    () => reauth?.serverBase ?? getServerBase() ?? API_BASE_DEFAULT
  );
  const [entry, setEntry] = useState("");
  const [entryError, setEntryError] = useState<FailureMessage | null>(null);
  // 서버 없이 코드만 받은 데스크탑: D0에서 서버를 마저 묻는다.
  const [pendingCode, setPendingCode] = useState<string | null>(null);
  // 「이메일 기억하기」(#4669): 테스트 프리필이 먼저이고, 없으면 이 서버에 기억한 이메일.
  const [remembered] = useState(createWebRememberedLogin);
  const [rememberOn, setRememberOn] = useState(() => remembered.isEnabled());
  const initialEmail = useRef<string | null>(null);
  if (initialEmail.current === null) {
    initialEmail.current = reauth
      ? (remembered.recall(reauth.serverBase) ?? "")
      : DEV_EMAIL !== ""
        ? DEV_EMAIL
        : (remembered.recall(absoluteApiBase()) ?? "");
  }
  // 사람이 이 칸에 글자를 친 적이 있는가. 있으면 서버를 바꿔도 그 글자가 이긴다.
  const emailTyped = useRef(false);
  const [email, setEmail] = useState(initialEmail.current);
  const [password, setPassword] = useState(() => (reauth ? "" : DEV_PASSWORD));
  const [workspace, setWorkspace] = useState(() => reauth?.workspaceId ?? CONFIGURED_WORKSPACE);
  const [workspaceOpen, setWorkspaceOpen] = useState(
    () => Boolean(reauth) || CONFIGURED_WORKSPACE !== ""
  );
  const [inviteCode, setInviteCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ConnectFailure | null>(null);
  const [fieldError, setFieldError] = useState<{
    field: "email" | "password";
    message: FailureMessage;
  } | null>(null);
  const [pendingFocus, setPendingFocus] = useState<Focus | null>(null);
  // 「비밀번호를 잊으셨나요?」 안내가 로그인 폼을 대신 보이는 중(ADR-0215 D5). 서버를 부르지 않는 화면이다.
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  // ⋯ 「처음 설치했어요」 안내가 첫 화면에 서 있는가(#8155).
  const [selfHostOpen, setSelfHostOpen] = useState(false);
  // 가입은 됐고 표시 이름 저장만 실패한 상태(fail-forward). 계정이 생겼으므로
  // 이 화면은 더 이상 가입 폼이 아니다: 뒤로가 없고 이메일·비밀번호는 잠긴다.
  const [joined, setJoined] = useState<JoinResponse | null>(null);
  const [profileName, setProfileName] = useState("");
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileFailed, setProfileFailed] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const online = useSyncExternalStore(subscribeOnline, readOnline, () => true);
  const discovery = useDiscovery();
  const prefill = useJoinPrefill();

  const entryRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const workspaceRef = useRef<HTMLInputElement>(null);
  const profileNameRef = useRef<HTMLInputElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const forgotRef = useRef<HTMLButtonElement>(null);
  const selfHostRef = useRef<HTMLParagraphElement>(null);
  const profileBusyRef = useRef(false);
  // 요청이 나간 동안의 동기 자물쇠. `busy` state는 다음 렌더에야 서므로, 같은
  // 틱에 겹친 두 제출(더블클릭·Enter 반복)은 state만으로는 못 막는다.
  const submitLockRef = useRef(false);
  const mountedRef = useRef(true);
  const stepRef = useRef(step);
  stepRef.current = step;
  // 참여 걸음에 지금 서 있는 초대. 참여를 보낸 사이 다른 초대가 오거나 걸음이 바뀌면, 먼저 보낸 것의 거절은 이 화면의 말이 아니다(#4253).
  const shownInvite = useRef<string | null>(null);
  shownInvite.current = step === "join" ? inviteCode : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      releaseSessionRestore();
    };
  }, []);

  const focusLater = useCallback((field: Focus) => {
    setPendingFocus(field);
  }, []);

  const goTo = useCallback(
    (next: OnboardingStep) => {
      const move = transitionFor(stepRef.current, next, reducedMotion);
      setDirection(move.direction);
      setEffect(move.effect);
      setRecoveryOpen(false);
      setStep(next);
    },
    [reducedMotion]
  );

  // 첫 그림 전에 선다(#5785): 초점이 그림 뒤 프레임에 오면 그 사이 친 글자가 어디에도 들어가지 않는다.
  useLayoutEffect(() => {
    if (!pendingFocus) return;
    const node = {
      entry: entryRef.current,
      email: emailRef.current,
      password: passwordRef.current,
      workspace: workspaceRef.current,
      "profile-name": profileNameRef.current,
      submit: submitRef.current,
      "forgot-link": forgotRef.current,
    }[pendingFocus];
    // 그 칸을 가진 화면이 마운트될 때까지 기다린다.
    if (!node) return;
    node.focus();
    // 「바꾸기」·「뒤로」가 앞 서버 주소를 채워 둔 칸: 골라 두면 그대로 붙여 넣기·타자가 그 글을 대신한다(#5785).
    if (pendingFocus === "entry") entryRef.current?.select();
    setPendingFocus(null);
  }, [pendingFocus, step, workspaceOpen]);

  // 첫 그림의 커서: D0은 입력 칸, D1은 이메일(채워져 있으면 비밀번호), D1′은 이메일.
  useLayoutEffect(() => {
    const first = initialStep.current;
    if (first === "welcome") focusLater("entry");
    else if (first === "sign-in") {
      focusLater(initialEmail.current?.trim() === "" ? "email" : "password");
    } else focusLater("email");
  }, [focusLater]);

  /** 서버를 이 기기의 선택으로 굳힌다. "" = 같은 출처(웹). */
  const commitServer = useCallback((base: string) => {
    // 서버가 바뀌면 앞 서버 로그인 걸음에서 친 비밀번호는 새 서버로 가지 않는다(이메일은 남긴다).
    const dropPasswordIfMoved = (next: string) => {
      if ((getServerBase() ?? "") !== next) setPassword("");
    };
    if (base === "") {
      dropPasswordIfMoved("");
      setServerBase(null);
      setServerUrl("");
      return;
    }
    const checked = normalizeServerUrl(base);
    if (!checked.ok) return;
    dropPasswordIfMoved(checked.base);
    setServerBase(checked.base);
    setServerUrl(checked.base);
    rememberRecentServer(checked.base);
    setRecent(readRecentServers());
  }, []);

  /** 서버가 정해진 뒤 로그인 칸에 보일 이메일. 사람이 친 글자와 테스트 프리필이 먼저다. */
  const emailForServer = useCallback(
    (current: string) => {
      if (emailTyped.current || DEV_EMAIL !== "") return current;
      return remembered.recall(absoluteApiBase()) ?? "";
    },
    [remembered]
  );

  const enterSignIn = useCallback(
    (base: string) => {
      commitServer(base);
      setFailure(null);
      setEntryError(null);
      setPendingCode(null);
      goTo("sign-in");
      const nextEmail = emailForServer(email);
      if (nextEmail !== email) setEmail(nextEmail);
      focusLater(nextEmail.trim() === "" ? "email" : "password");
    },
    [commitServer, email, emailForServer, focusLater, goTo]
  );

  const enterJoin = useCallback(
    (base: string, code: string) => {
      if (!isThisPage(base)) releaseInvite();
      commitServer(base);
      setInviteCode(code);
      setFailure(null);
      setEntryError(null);
      setPendingCode(null);
      goTo("join");
      focusLater("email");
    },
    [commitServer, focusLater, goTo]
  );

  // 딥링크(데스크탑 `oort://join`, 브라우저 `?code=`)가 이 화면을 연 뒤에도 새
  // 링크가 오면 다시 적용한다. 링크는 D0을 건너뛴다(ADR-0193 D7). 마운트 때의 링크는 첫 그림 전에 적용한다(#5785):
  // 로그인 화면은 처음부터 그 서버·걸음·초점으로 서고, 그 뒤로는 사람(또는 새 링크)만 그것을 바꾼다.
  useLayoutEffect(() => {
    if (reauth || !prefill) return;
    if (prefill.inviteCode !== "") {
      // 웹의 초대는 페이지 주소로 오고, 그 주소의 호스트가 곧 서버다(ADR-0243 D1): 이 기기가 앞서 다른 서버를 골라 두었어도
      // 초대 코드를 그쪽으로 보내지 않는다. 데스크탑의 `oort://join?code=`만 골라 둔 서버를 쓴다.
      const base = prefill.serverUrl || (IS_TAURI ? getServerBase() : null) || "";
      if (base === "" && requiresServer) {
        setPendingCode(prefill.inviteCode);
        goTo("welcome");
        focusLater("entry");
        return;
      }
      enterJoin(base, prefill.inviteCode);
      return;
    }
    if (prefill.serverUrl !== "") enterSignIn(prefill.serverUrl);
    // enterJoin/enterSignIn은 email을 읽는다. 새 링크가 올 때만 다시 돈다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill]);

  // 화면이 초대를 놓으면(로그인 걸음, 새 링크 넣기) 이 탭이 들고 있던 것도 지운다(ADR-0243 D9). 「뒤로」는 놓지 않는다.
  const holdsInvite = step === "join" || pendingCode !== null;
  useEffect(() => {
    if (!reauth && !holdsInvite) releaseInvite();
  }, [reauth, holdsInvite]);

  /**
   * 재설정·첫 주인 링크를 claim 화면으로 넘긴다(D0의 한 칸과 안내 화면의 입구가 같이 쓴다). 데스크탑은
   * 링크의 서버를 먼저 저장하므로 바꾸기 전의 선택을 적어 둔다: claim 화면에서 서버를 거절하면 그것으로
   * 되돌린다(`rejectHost`).
   */
  function openClaimLink(origin: string, token: string) {
    releaseInvite();
    const move = claimHandoff({
      origin,
      token,
      pageOrigin: window.location.origin,
      isTauri: IS_TAURI,
    });
    if (move.serverBase !== undefined) {
      rememberServerBeforeClaim(getServerBase());
      setServerBase(move.serverBase);
    }
    navigateTo(move.href);
  }

  function onWelcomeSubmit() {
    setEntryError(null);
    const decision = classifyEntry(entry);
    switch (decision.kind) {
      case "empty":
        if (!requiresServer) {
          // 웹: 빈 칸은 「이 페이지의 서버」다(옛 S1의 「비워 두면 …」 그대로).
          if (pendingCode) enterJoin("", pendingCode);
          else enterSignIn("");
          return;
        }
        setEntryError({ key: "auth.entry.addressRequired" });
        focusLater("entry");
        return;
      case "server":
        if (pendingCode) enterJoin(decision.base, pendingCode);
        else enterSignIn(decision.base);
        return;
      case "invite": {
        const base = decision.serverUrl || getServerBase() || "";
        if (base === "" && requiresServer) {
          setPendingCode(decision.inviteCode);
          setEntry("");
          focusLater("entry");
          return;
        }
        if (isThisPage(base)) holdInvite(decision.inviteCode);
        enterJoin(base, decision.inviteCode);
        return;
      }
      case "claim":
        openClaimLink(decision.origin, decision.token);
        return;
      case "invalid":
        setEntryError(decision.message);
        focusLater("entry");
        return;
    }
  }

  /**
   * D0로 돌아간다. 링크로 연 D1′에서 뒤로를 누르면 초대 코드를 들고 간다: D0이
   * 「초대 코드를 받았어요. 어느 팀 서버인가요?」로 이어받고 [계속]은 다시 D1′이다.
   * 코드 판정 오류의 [링크 다시 넣기]는 코드를 버린다(그 코드는 쓸 수 없다).
   */
  function backToWelcome(options: { keepInvite?: boolean } = {}) {
    setFailure(null);
    setFieldError(null);
    setPendingCode(options.keepInvite && step === "join" && inviteCode !== "" ? inviteCode : null);
    setEntry(serverUrl);
    goTo("welcome");
    focusLater("entry");
  }

  /** ⋯ 「처음 설치했어요」. 안내는 설치 링크를 넣을 칸이 있는 첫 화면에 선다. */
  function openSelfHost() {
    if (step !== "welcome") backToWelcome({ keepInvite: true });
    setSelfHostOpen(true);
  }

  function openRecovery() {
    setFailure(null);
    setFieldError(null);
    setRecoveryOpen(true);
  }

  function closeRecovery() {
    setRecoveryOpen(false);
    focusLater("forgot-link");
  }

  async function signIn() {
    if (submitLockRef.current) return;
    setFailure(null);
    setFieldError(null);
    // 빈 칸은 서버에 묻기 전에 그 칸에서 말한다.
    if (email.trim() === "") {
      setFieldError({ field: "email", message: { key: "auth.field.emailRequired" } });
      focusLater("email");
      return;
    }
    if (password === "") {
      setFieldError({ field: "password", message: { key: "auth.field.passwordRequired" } });
      focusLater("password");
      return;
    }
    submitLockRef.current = true;
    setBusy(true);
    try {
      if (reauth) {
        const result = await addAccount({
          email,
          password,
          workspace,
          server: reauth.serverBase,
        });
        if (result.kind === "added" || result.kind === "existing") {
          remembered.remember(reauth.serverBase, email);
          reauth.onCompleted(result);
          return;
        }
        if (!mountedRef.current) return;
        setPassword("");
        setFailure({
          message: {
            key:
              result.kind === "replace-needs-confirmation"
                ? "workspace.switch.reauthReplaceBlocked"
                : "workspace.switch.reauthSlotsFull",
          },
          suggestSignIn: false,
          retryable: false,
        });
        focusLater("password");
        return;
      }
      const session = await login(email, password, workspace);
      // 화면이 이미 내려갔다면(뒤로·다른 링크) 늦은 응답은 상태를 건드리지 않는다.
      if (!mountedRef.current) return;
      // 로그인에 성공한 뒤에만 기억한다(오타는 남기지 않는다). 꺼져 있으면 아무것도 쓰지 않는다.
      remembered.remember(absoluteApiBase(), email);
      // 이미 계정이 있는 사람의 맥 앱 로그인: 이 기기에 「본 것」 표지가 없으면 온보딩이 한 번 선다(#6725).
      recordLoginFirstRun(session);
      onLoggedIn(session);
    } catch (err) {
      if (!mountedRef.current) return;
      const copy = signInFailureCopy(err);
      // ADR-0227 D9 (#6493): 401은 이메일·비밀번호·워크스페이스를 가리지 않고 한 문장으로
      // 말하며, 칸마다 빨간 줄을 긋지 않는다. 400·429·403·네트워크 오류도 같은 배너 자리에 선다.
      setFailure(copy);
      if (err instanceof ApiError && err.status === 401) {
        // 비밀번호는 거절된 뒤에 남기지 않는다(#2809). 다시 넣고 들어간다.
        setPassword("");
        focusLater("password");
      } else if (
        "key" in copy.message &&
        copy.message.key === "auth.signIn.workspaceIdFormat"
      ) {
        // 워크스페이스 모양 400 문장이 설 때만 고칠 칸으로 초점을 옮긴다(#6515).
        // 접혀 있었으면 펼쳐서 바로 고칠 수 있게 한다.
        setWorkspaceOpen(true);
        focusLater("workspace");
      } else {
        // 서버가 비밀번호를 판정한 게 아니다(응답 없음·연결 실패·서버 오류). 입력은
        // 그대로 두고 커서를 「들어가기」에 둔다. 비밀번호 칸에 포커스 링을 세우면
        // 틀렸다는 말로 읽힌다(#3267).
        focusLater("submit");
      }
    } finally {
      submitLockRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  function finishJoin(join: JoinResponse, member: Member) {
    onLoggedIn({ ...join, member });
    releaseSessionRestore();
  }

  async function patchProfileName(join: JoinResponse) {
    if (profileBusyRef.current) return;
    profileBusyRef.current = true;
    setProfileBusy(true);
    setProfileError(null);
    try {
      const member = await changeMyDisplayName(join.member.workspaceId, profileName);
      finishJoin(join, member);
    } catch (err) {
      setProfileFailed(true);
      setProfileError(displayNameSaveMessage(err));
      // 배너는 role="alert"이고 포커스 자리가 아니다. 이름 칸이 포커스 자리다.
      focusLater("profile-name");
    } finally {
      profileBusyRef.current = false;
      setProfileBusy(false);
    }
  }

  function wantsNamePatch(join: JoinResponse): boolean {
    const name = profileName.trim();
    return name !== "" && name !== join.member.displayName.trim();
  }

  async function join() {
    if (submitLockRef.current) return;
    submitLockRef.current = true;
    setFailure(null);
    setBusy(true);
    holdSessionRestore();
    let session: JoinResponse;
    try {
      session = await joinWithInvite(inviteCode, email, password);
    } catch (err) {
      submitLockRef.current = false;
      releaseSessionRestore();
      if (!mountedRef.current) return;
      const next = joinFailureCopy(err);
      // 끝난 초대는 새로 고쳐도 다시 서지 않는다. 채운 칸은 그대로 둔다(ADR-0243 D9).
      if (next.inviteOver) releaseInvite(inviteCode);
      setBusy(false);
      if (shownInvite.current !== inviteCode) return;
      setFailure(next);
      if (next.suggestSignIn) {
        goTo("sign-in");
        focusLater("password");
      }
      return;
    }
    releaseInvite(inviteCode);
    if (session.createdMember) {
      // 가입 성공 순간에 쓴다. 이름 저장보다 먼저, 한 번(#2301).
      recordFreshSignupFirstRun(session);
    } else {
      // 이미 있던 멤버의 재가입도 첫 실행 두 표지를 받는다.
      recordFirstRunPending(session.member.workspaceId);
    }
    // 첫 실행의 「내 컴퓨터의 에이전트」는 팀 에이전트 유무와 무관한 개인 도구 단계다(#6616, ADR-0228 로2).
    submitLockRef.current = false;
    if (!mountedRef.current) return;
    setBusy(false);
    if (session.createdMember && wantsNamePatch(session)) {
      setJoined(session);
      await patchProfileName(session);
      return;
    }
    finishJoin(session, session.member);
  }

  function onSignInSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy || submitLockRef.current) return;
    void signIn();
  }

  function onJoinSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy || profileBusy || submitLockRef.current) return;
    if (joined) {
      if (profileFailed || !wantsNamePatch(joined)) {
        finishJoin(joined, joined.member);
        return;
      }
      void patchProfileName(joined);
      return;
    }
    void join();
  }

  const profileFieldError =
    profileName.trim() === "" ? null : displayNameFieldError(profileName);

  const guideCopy = connectGuide(
    step,
    {
      offline: !online,
      // 409 「이미 가입한 초대」로 D1에 넘어온 것은 실패가 아니라 안내다.
      failed:
        (failure !== null && !(step === "sign-in" && failure.suggestSignIn)) ||
        (step === "sign-in" && fieldError !== null) ||
        profileError !== null ||
        (step === "welcome" && entryError !== null),
      busy: busy || profileBusy,
    },
    {
      pendingInviteCode: pendingCode !== null,
      nameSaveFailed: joined !== null && profileError !== null,
      savingName: joined !== null && profileBusy,
      inviteOver: failure?.inviteOver,
    }
  );

  const guide = formatConnectGuide(formatMessage, guideCopy);
  const fieldErrorText = fieldError === null
    ? null
    : failureMessageText(formatMessage, fieldError.message);

  const notices = (
    <>
      <UpdateNotice />
      {!reauth && TEST_PREFILL_ACTIVE && (
        <InlineBanner
          tone="neutral"
          icon={<FlaskConical className="size-4" aria-hidden />}
          message={
            DEV_EMAIL !== ""
              ? formatMessage("auth.prefill.email", { email: DEV_EMAIL })
              : formatMessage("auth.prefill.password")
          }
          testId="connect-test-prefill"
        />
      )}
      {!online && <LoginNoticeRow text={formatMessage("auth.connection.offlineBanner")} testId="connect-offline" />}
      {sessionNotice}
    </>
  );

  const workspaceFormatFailed =
    failure !== null &&
    "key" in failure.message &&
    failure.message.key === "auth.signIn.workspaceIdFormat";

  function failureBanner() {
    if (failure === null) return null;
    // 코드 판정(404/409/410/403)은 이 화면에 코드 칸이 없다. 다음 행동은 D0에서
    // 새 링크를 붙여 넣는 것이다.
    const relink = failure.onGateway === true;
    // 로그인 실패는 비밀번호를 비웠으므로 같은 입력으로 다시 보낼 것이 없다.
    const retry = step === "join" && failure.retryable && !busy;
    return (
      <InlineBanner
        tone="error"
        message={failureMessageText(formatMessage, failure.message)}
        messageId="connect-login-error-message"
        actionLabel={relink ? formatMessage("auth.join.enterLinkAgain") : retry ? formatMessage("common.action.retry") : undefined}
        onAction={relink ? () => backToWelcome() : retry ? () => void join() : undefined}
        testId="login-error"
      />
    );
  }

  const chipBase = serverUrl === "" ? `https://${pageHost()}` : serverUrl;

  const signInScreen = (
    <OnboardingColumn testId="onboarding-sign-in">
      <div data-onboarding-screen="sign-in" className="contents">
        <EntryGuide expression={guide.expression} line={guide.line} detail={guide.detail} />
        <ServerChip
          base={chipBase}
          onChange={reauth ? undefined : () => backToWelcome()}
          changeDisabled={busy}
        />
        {notices}
        <form onSubmit={onSignInSubmit} className="flex flex-col gap-4" noValidate>
          <OnboardingFieldBlock
            id="connect-email"
            label={formatMessage("auth.field.email")}
            error={fieldError?.field === "email" ? fieldErrorText : null}
            errorId="connect-email-error"
            errorTestId="login-email-error"
          >
            <Input
              id="connect-email"
              ref={emailRef}
              className={ONBOARDING_FIELD_CLASS}
              type="email"
              value={email}
              onChange={(e) => {
                emailTyped.current = true;
                setEmail(e.target.value);
                if (fieldError?.field === "email") setFieldError(null);
                if (failure && !failure.suggestSignIn) setFailure(null);
              }}
              autoComplete="username"
              required
              aria-invalid={fieldError?.field === "email" || undefined}
              aria-describedby={fieldError?.field === "email" ? "connect-email-error" : undefined}
              data-testid="login-email"
            />
          </OnboardingFieldBlock>
          <OnboardingFieldBlock
            id="connect-password"
            label={formatMessage("auth.field.password")}
            error={fieldError?.field === "password" ? fieldErrorText : null}
            errorId="connect-password-error"
            errorTestId="login-password-error"
          >
            <SecretInput
              id="connect-password"
              ref={passwordRef}
              className={ONBOARDING_FIELD_CLASS}
              revealable={false}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (fieldError?.field === "password") setFieldError(null);
                if (failure && !failure.suggestSignIn) setFailure(null);
              }}
              autoComplete="current-password"
              required
              aria-invalid={fieldError?.field === "password" || undefined}
              aria-describedby={fieldError?.field === "password" ? "connect-password-error" : undefined}
              data-testid="login-password"
            />
          </OnboardingFieldBlock>
          <div className="entry-links">
            <button
              type="button"
              ref={forgotRef}
              onClick={openRecovery}
              className="tap-target press rounded-sm text-meta text-ink-muted underline underline-offset-4 hover:text-ink focus-visible:focus-ring"
              data-testid="login-forgot"
            >
              {formatMessage("recovery.help.link")}
            </button>
            {/* 「다시 로그인」은 그 칸의 워크스페이스로만 받는다(ADR-0227 D7): 접어서 비우는 단추를 두지 않는다. */}
            {!reauth && (
              <button
                type="button"
                onClick={() => {
                  if (workspaceOpen) {
                    setWorkspaceOpen(false);
                    setWorkspace("");
                  } else {
                    setWorkspaceOpen(true);
                  }
                }}
                aria-expanded={workspaceOpen}
                aria-controls="connect-workspace-field"
                className="tap-target press rounded-sm text-meta text-ink-muted underline underline-offset-4 hover:text-ink focus-visible:focus-ring"
                data-testid="login-workspace-toggle"
              >
                {formatMessage(LOGIN_OTHER_WORKSPACE_LABEL_KEY)}
              </button>
            )}
          </div>
          {workspaceOpen && (
            <div id="connect-workspace-field">
              <OnboardingFieldBlock
                id="connect-workspace"
                label={formatMessage(LOGIN_WORKSPACE_ID_LABEL_KEY)}
                hint={
                  reauth
                    ? formatMessage("auth.signIn.reauthWorkspaceHint")
                    : formatMessage("auth.signIn.workspaceNameHint", {
                        defaultHint: formatMessage("auth.signIn.defaultWorkspaceHint"),
                      })
                }
                hintId="connect-workspace-hint"
              >
                {/* 「다시 로그인」(#6849): 날 ID가 아니라 이 기기 장부의 이름을 보이고 고칠 수 없다. 보내는 값은 그대로 ID다
                    (장부의 이름은 영문 이름이 아니라서 로그인 칸이 받는 꼴이 아니다). 이름이 없으면 ID를 보인다. */}
                <Input
                  id="connect-workspace"
                  ref={workspaceRef}
                  className={ONBOARDING_FIELD_CLASS}
                  value={reauth ? (reauth.workspaceName?.trim() || workspace) : workspace}
                  readOnly={reauth ? true : undefined}
                  onChange={(e) => {
                    if (reauth) return;
                    setWorkspace(e.target.value);
                    if (failure && !failure.suggestSignIn) setFailure(null);
                  }}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={formatMessage("auth.signIn.workspacePlaceholder")}
                  aria-invalid={workspaceFormatFailed || undefined}
                  aria-describedby={
                    workspaceFormatFailed
                      ? "connect-login-error-message connect-workspace-hint"
                      : "connect-workspace-hint"
                  }
                  data-testid="login-workspace"
                />
              </OnboardingFieldBlock>
            </div>
          )}
          <RememberEmailToggle
            checked={rememberOn}
            onCheckedChange={(next) => {
              // 끄는 순간 저장된 이메일이 전부 지워진다(코어 규칙).
              remembered.setEnabled(next);
              setRememberOn(next);
            }}
          />
          {failureBanner()}
          <Button
            ref={submitRef}
            type="submit"
            className={`${ONBOARDING_ACTION_CLASS} aria-busy:pointer-events-none`}
            disabled={!online}
            aria-busy={busy || undefined}
            aria-disabled={busy || undefined}
            title={online ? undefined : formatMessage("auth.connection.offlineDisabled")}
            data-testid="login-submit"
          >
            {busy ? formatMessage("auth.signIn.submitting") : formatMessage("auth.signIn.submit")}
          </Button>
        </form>
      </div>
    </OnboardingColumn>
  );

  const recoveryScreen = (
    <PasswordHelpScreen
      serverBase={chipBase}
      email={email}
      onBack={closeRecovery}
      onOpenClaimLink={(link) => openClaimLink(link.origin, link.token)}
    />
  );

  const joinSubmitLabel = joined
    ? profileFailed
      ? formatMessage("auth.navigation.continue")
      : profileBusy
        ? formatMessage("auth.join.saving")
        : formatMessage("auth.join.submit")
    : busy
      ? formatMessage("auth.join.submitting")
      : formatMessage("auth.join.submit");

  const joinScreen = (
    <OnboardingColumn testId="onboarding-join">
      <div data-onboarding-screen="join" className="contents">
        <EntryGuide expression={guide.expression} line={guide.line} detail={guide.detail} />
        <ServerChip base={chipBase} />
        {notices}
        <form onSubmit={onJoinSubmit} className="flex flex-col gap-4" noValidate>
          <OnboardingFieldBlock id="connect-email" label={formatMessage("auth.field.email")}>
            <Input
              id="connect-email"
              ref={emailRef}
              className={ONBOARDING_FIELD_CLASS}
              type="email"
              value={email}
              onChange={(e) => {
                emailTyped.current = true;
                setEmail(e.target.value);
              }}
              autoComplete="username"
              readOnly={joined !== null}
              required
              data-testid="login-email"
            />
          </OnboardingFieldBlock>
          <OnboardingFieldBlock
            id="connect-password"
            label={formatMessage("auth.field.password")}
            hint={formatMessage("auth.join.passwordHint")}
            hintId="connect-password-hint"
          >
            <SecretInput
              id="connect-password"
              ref={passwordRef}
              className={ONBOARDING_FIELD_CLASS}
              revealable={false}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              readOnly={joined !== null}
              required
              aria-describedby="connect-password-hint"
              data-testid="login-password"
            />
          </OnboardingFieldBlock>
          {profileError ? (
            <InlineBanner
              tone="error"
              message={formatMessage("auth.join.displayNameSaveFailed", { reason: profileError })}
              messageId="onboarding-profile-banner-text"
              testId="onboarding-profile-banner"
              actionLabel={formatMessage("common.action.retry")}
              onAction={() => {
                if (!joined) return;
                setProfileFailed(false);
                void patchProfileName(joined);
              }}
              actionBusy={profileBusy}
            />
          ) : null}
          <OnboardingFieldBlock
            id="onboarding-profile-name"
            label={formatMessage("auth.join.displayName")}
            optional
            hint={profileError ? undefined : formatMessage("auth.join.displayNameHint")}
            hintId="onboarding-profile-name-hint"
            error={profileFieldError}
            errorId="onboarding-profile-name-error"
            errorTestId="onboarding-profile-name-error"
          >
            <Input
              id="onboarding-profile-name"
              ref={profileNameRef}
              className={ONBOARDING_FIELD_CLASS}
              name="displayName"
              value={profileName}
              autoComplete="nickname"
              aria-invalid={profileFieldError ? true : undefined}
              aria-describedby={
                [
                  profileFieldError
                    ? "onboarding-profile-name-error"
                    : profileError
                      ? null
                      : "onboarding-profile-name-hint",
                  profileError ? "onboarding-profile-banner-text" : null,
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              data-testid="onboarding-profile-name"
              onChange={(e) => {
                setProfileName(e.target.value);
                if (profileFailed) {
                  setProfileFailed(false);
                  setProfileError(null);
                }
              }}
            />
          </OnboardingFieldBlock>
          {failureBanner()}
          {joined === null && joinConsent && <JoinConsent key={JSON.stringify(joinConsent.prompt.recipients)} {...joinConsent} disabled={busy} />}
          <Button
            ref={submitRef}
            type="submit"
            className={`${ONBOARDING_ACTION_CLASS} aria-busy:pointer-events-none`}
            // 진행 중은 aria-busy + 「…중」 문장이다. 흐리게 막지 않는다(States.tsx).
            disabled={
              joined && profileFailed
                ? false
                : !online || profileFieldError !== null
            }
            aria-busy={busy || profileBusy || undefined}
            aria-disabled={busy || profileBusy || undefined}
            title={online ? undefined : formatMessage("auth.connection.offlineDisabled")}
            data-testid="login-submit"
          >
            {joinSubmitLabel}
          </Button>
          {joined === null && (
            <p className="break-keep text-meta text-ink-muted" data-testid="join-sign-in-instead">
              {formatMessage("auth.join.alreadyHaveAccount")}{" "}
              <button
                type="button"
                className="tap-target press rounded-sm font-semibold text-signal-text underline underline-offset-4 focus-visible:focus-ring"
                onClick={() => {
                  setFailure(null);
                  goTo("sign-in");
                  const nextEmail = emailForServer(email);
                  if (nextEmail !== email) setEmail(nextEmail);
                  focusLater(nextEmail.trim() === "" ? "email" : "password");
                }}
                data-testid="join-sign-in-link"
              >
                {formatMessage("auth.signIn.link")}
              </button>
            </p>
          )}
        </form>
      </div>
    </OnboardingColumn>
  );

  const welcomeScreen = (
    <WelcomeStep
      guide={guide}
      entry={entry}
      onEntryChange={(value) => {
        setEntry(value);
        setEntryError(null);
      }}
      entryError={entryError === null ? null : failureMessageText(formatMessage, entryError)}
      onSubmit={onWelcomeSubmit}
      entryRef={entryRef}
      discovery={discovery}
      recent={recent}
      onPickServer={(base) => {
        if (pendingCode) enterJoin(base, pendingCode);
        else enterSignIn(base);
      }}
      sameOriginHint={!requiresServer}
      selfHostOpen={selfHostOpen}
      selfHostRef={selfHostRef}
      notices={notices}
    />
  );

  const dots =
    step === "sign-in"
      ? onboardingDots("login", "sign-in")
      : step === "join"
        ? onboardingDots("invite", "join")
        : null;
  const showBack = step !== "welcome" && joined === null;

  return (
    // 장면(`EntryScene`)은 슬라이드 밖이라 걸음이 바뀌어도 그대로 있고 오른쪽 열만 바뀐다. 56 머리 줄에 뒤로 ·
    // 진행 점(#2807) · 언어 칩(#4670) · ⋯(#8155). D0은 점이 없다: 끝 칸은 점이 없어도 셋째 칸에 선다(tokens.css, #5101).
    <EntryScene
      expression={recoveryOpen ? PASSWORD_HELP_EXPRESSION : guide.expression}
      screen={recoveryOpen ? "recovery" : joined !== null ? "joined" : step}
      top={
        <header
          className="onboarding-step-chrome"
          data-testid="onboarding-step-chrome"
          {...titlebarDragProps(IS_TAURI)}
        >
          {showBack ? (
            <Button
              type="button"
              variant="ghost"
              data-testid="onboarding-back"
              disabled={busy || profileBusy}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() =>
                recoveryOpen
                  ? closeRecovery()
                  : reauth
                    ? reauth.onCancel()
                    : backToWelcome({ keepInvite: true })
              }
            >
              <ArrowLeft aria-hidden="true" />
              {formatMessage("auth.navigation.back")}
            </Button>
          ) : (
            <span />
          )}
          <OnboardingDots dots={dots} />
          <div className="entry-corner">
            <LanguageChip />
            {!reauth && joined === null && (
              <EntryMenu
                onFirstInstall={openSelfHost}
                onFirstInstallShown={() => selfHostRef.current?.focus()}
                disabled={busy || profileBusy}
              />
            )}
          </div>
        </header>
      }
    >
      <OnboardingSlideTransition
        transitionKey={step}
        direction={direction}
        effect={effect}
        className="flex w-full justify-center"
      >
        {step === "welcome"
          ? welcomeScreen
          : step === "sign-in"
            ? recoveryOpen
              ? recoveryScreen
              : signInScreen
            : joinScreen}
      </OnboardingSlideTransition>
    </EntryScene>
  );
}
