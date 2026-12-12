import { failureMessageText } from "@momo/core/features/auth/failureMessage";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { ChevronRight, Link as LinkIcon, Loader2, LogIn, Plus, type LucideIcon } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  restoreDialogOpenerFocus,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { Input } from "@/design/ui/input";
import { useSession } from "@/app/session";
import { InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import {
  CopyButton,
  KeyValueRows,
  OperatorNotice,
} from "@/features/settings/SettingsFields";
import { LOGIN_WORKSPACE_ID_LABEL_KEY } from "@/features/auth/loginWorkspaceEntry";
import { useJoinPrefill } from "@/features/auth/useJoinPrefill";
import { ApiError, type LoginResponse } from "@momo/core/lib/api";
import {
  joinFailureCopy,
  signInFailureCopy,
  type ConnectFailure,
} from "@momo/core/features/auth/connectModel";
import {
  accountSlotsFull,
  addAccount,
  addAccountByInvite,
  getCurrentSlot,
  subscribeAccountAdded,
  subscribeSession,
  type AddAccountResult,
} from "@/lib/session";
import {
  recordFreshSignupFirstRun,
  recordLoginFirstRun,
} from "@/features/welcome/freshSignupFirstRun";
import { beginWorkspaceAdd, endWorkspaceAdd } from "@/app/workspaceSwitch";
import { classifyEntry, serverLabel } from "@/features/auth/entryInput";
import { normalizeServerUrl } from "@momo/core/lib/serverUrl";
import { PRIMARY_ACTION_SHORTCUT } from "@/app/keyboardShortcuts";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  createWorkspace,
  type CreatedWorkspace,
} from "@momo/core/features/settings/api";
import {
  errorMessage,
  isOperatorDenied,
  isSlugConflict,
  isWorkspaceOperator,
  normalizeSlug,
  slugError,
  workspaceNameError,
} from "@momo/core/features/settings/model";
import {
  AddWorkspaceOpenContext,
  AddWorkspaceOpenStateContext,
} from "./useAddWorkspace";
import { memberFor, useDirectory } from "./useWorkspace";
import {
  browserOpenHref,
  isSameServer,
  joinTargetFromSignedInLink,
  opensInBrowser,
  joinTargetFromEntry,
  pastesAfterLogout,
  probeServerReachable,
  type JoinTarget,
} from "./joinHandoff";
import { absoluteApiBase } from "@/lib/serverBase";
import { IS_TAURI } from "@/lib/env";
import { BlockedReason } from "@/features/common/BlockedReason";

// =============================================================================
// 워크스페이스 추가 다이얼로그 (검수 피드백 #4a-2 → #5785 두 카드 → #6849 세 길, ADR-0227 D8).
//
// The rail's [+] used to route to /settings, which is where the create form
// happens to live — so "add a workspace" left the rail and landed on a page
// about everything else. This is the web sibling of what MOMO-614 did to 채널
// 만들기: the form comes to the action's own seat, owned once by the shell.
//
// The first screen is three cards (the Buzz "Add a community" shape): 초대로 참여,
// 이미 계정이 있어요, 새로 만들기 — each an icon tile, a title over one sentence, and
// a chevron. All three are plain buttons in tab order, and ↑/↓ also walk them.
//
// The device holds up to nine sign-ins (ADR-0227 D1), so adding a workspace no
// longer signs anybody out (I-8): the new account is signed in from inside this
// dialog, takes a slot of its own, and the tab switches to it; the account the
// person was on stays signed in (`addAccount` · `addAccountByInvite`). A failure
// leaves the current workspace, its screen and its session as they were, and the
// reason is said here. Only this server is added in place (I-15):
//
//   이미 계정이 있어요  workspace name + email + password. The server is this one and
//                    is not a field.
//   초대로 참여        an invite for THIS server is redeemed in place (email, password,
//                    the name the team sees). Another server keeps the behaviour it
//                    had before this card: the web opens it in a new tab (the page's
//                    CSP cannot reach it), the desktop offers the link to copy and a
//                    plain logout (`joinHandoff.ts`).
//   새로 만들기        the settings form in a dialog, gated by the SERVER on the
//                    instance operator (require_instance_operator, MOMO-583). A member
//                    or guest confirmed by the roster is told up front that this
//                    account cannot. Once made, 「들어가기」 opens one sign-in with the
//                    server, the workspace and the email filled in and asks for the
//                    password once (ADR-0227 D8 · O-3: no new credential path, so
//                    nothing filled in is a password).
//
// A join link that arrives while signed in (the page URL on the web, an oort://
// link on the desktop) opens this dialog on a confirm step and does nothing else
// until 「계속」 (I-9). With nine accounts on the device 「이미 계정이 있어요」 stays on
// screen with the reason and does not lead anywhere (house rule #1383); 「초대로 참여」
// stays open and only an invite for this server stops before sending (#6874).
// =============================================================================

const FORM_ID = "add-workspace-form";
const JOIN_FORM_ID = "add-workspace-join-form";
const ACCOUNT_FORM_ID = "add-workspace-account-form";

/** 다이얼로그를 닫아도 남는 입력. 지운 적 없는 글은 지워지지 않는다. */
export interface WorkspaceDraft {
  name: string;
  slug: string;
}

const EMPTY_DRAFT: WorkspaceDraft = { name: "", slug: "" };

/** 초대로 더한 계정의 첫 실행 표지: 로그인 화면의 참여와 같다. 이미 있던 멤버는 로그인과 같은 판정. */
function recordInviteFirstRun(added: LoginResponse): void {
  if ("createdMember" in added && added.createdMember === true) recordFreshSignupFirstRun(added);
  else recordLoginFirstRun(added);
}

/**
 * 창 안의 걸음. 열 때마다 `choose`에서 시작한다(패널은 열려 있는 동안만 마운트된다). 참여 칸의 링크는
 * 초대 코드(bearer 비밀)를 실을 수 있어서 provider 초안이 아니라 이 패널에만 든다: 닫으면 사라진다.
 */
type Step =
  | "choose"
  | "create"
  | "join"
  | "confirm"
  | "link"
  | "sign-in"
  | "enter"
  | "join-account";

/**
 * Label, control, then one line under it that is either the hint or the error,
 * with the control wired to both ids. The settings `Field` renders the same
 * shape but does not put `aria-invalid`/`aria-describedby` on the control, so a
 * rejection that is only red text is a rejection a screen reader never hears;
 * here it is part of the field. (Same helper 채널 만들기 uses, kept local so the
 * two dialogs do not couple.)
 */
function WorkspaceDialogField({
  label,
  htmlFor,
  hint,
  error,
  children,
}: {
  label: string;
  htmlFor: string;
  hint: string;
  error: string | null;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={htmlFor} className="text-meta text-ink-muted">
        {label}
      </label>
      {children}
      {error ? (
        <p
          className="text-meta text-danger"
          role="alert"
          id={`${htmlFor}-error`}
          data-testid={`${htmlFor}-error`}
        >
          {error}
        </p>
      ) : (
        <p className="text-meta text-ink-muted" id={`${htmlFor}-hint`}>
          {hint}
        </p>
      )}
    </div>
  );
}

/**
 * One of the two first-screen cards. A real `<button>`: the whole card is the
 * target, its accessible name is the title and its description is the sentence
 * (wired by id, so the chevron and the tile are not read). A card the account
 * cannot use stays on screen with its reason (house rule #1383: an ineligible
 * option is not hidden) and is `aria-disabled` rather than `disabled`, so it keeps
 * its tab stop and the reason is still heard; it loses the chevron because it
 * leads nowhere. It wears `cursor-not-allowed` and no press paint: nothing
 * happens on press, so nothing may look pressed (pressLedger excludes the pair).
 */
function ChoiceCard({
  icon: Icon,
  title,
  lead,
  onChoose,
  unavailable = false,
  buttonRef,
  onKeyDown,
  testId,
}: {
  icon: LucideIcon;
  title: string;
  lead: string;
  onChoose: () => void;
  unavailable?: boolean;
  buttonRef: Ref<HTMLButtonElement>;
  onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  testId: string;
}) {
  const titleId = useId();
  const leadId = useId();
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-labelledby={titleId}
      aria-describedby={leadId}
      aria-disabled={unavailable || undefined}
      onClick={() => {
        if (!unavailable) onChoose();
      }}
      onKeyDown={onKeyDown}
      data-testid={testId}
      data-unavailable={unavailable ? "" : undefined}
      className={
        unavailable
          ? "tap-target flex w-full min-w-0 cursor-not-allowed items-center gap-3 rounded-lg border border-line p-3 text-left focus-visible:focus-ring"
          : "tap-target flex w-full min-w-0 items-center gap-3 rounded-lg border border-line p-3 text-left press-instant-fill hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring"
      }
    >
      <span
        className="flex size-control-lg shrink-0 items-center justify-center rounded-md bg-surface-muted text-ink"
        aria-hidden="true"
      >
        <Icon className="size-4" aria-hidden="true" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span
          id={titleId}
          className={
            unavailable
              ? "text-label font-semibold text-ink-muted"
              : "text-label font-semibold text-ink"
          }
        >
          {title}
        </span>
        <span id={leadId} className="break-keep text-meta text-ink-muted">
          {lead}
        </span>
      </span>
      {unavailable ? null : (
        <ChevronRight
          className="size-4 shrink-0 text-ink-muted"
          aria-hidden="true"
        />
      )}
    </button>
  );
}

function AddWorkspacePanel({
  draft,
  setDraft,
  onOpenChange,
  opener,
  initialLink,
}: {
  draft: WorkspaceDraft;
  setDraft: (next: WorkspaceDraft) => void;
  onOpenChange: (open: boolean) => void;
  opener?: DialogFocusTarget | null;
  /** 로그인한 채 받은 참여 링크(ADR-0227 D8 · I-9). 있으면 확인 걸음부터 선다. */
  initialLink?: JoinTarget | null;
}) {
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const { session, workspaceId, logout } = useSession();
  const directoryQuery = useDirectory(workspaceId);
  const self = memberFor(directoryQuery.directory, session.member.id);
  // 서버 운영자는 소유자·관리자 가운데 허용 목록에 든 사람이다. 목록은 서버만 안다. 명부를 읽어 멤버·게스트로
  // 확정된 사람만 「이 계정으로는 못 만든다」고 미리 말한다(WorkspaceSection의 `confirmedNonOperator`와 같은 판정).
  const confirmedNonOperator =
    directoryQuery.isSuccess && !isWorkspaceOperator(self?.role);
  // 이 기기에 더 넣을 칸이 없다(ADR-0227 O-1: 아홉). 더하기 자신과 같은 판정이다(`accountSlotsFull`).
  const slotsFull = useSyncExternalStore(subscribeSession, accountSlotsFull, accountSlotsFull);

  const [step, setStep] = useState<Step>(initialLink ? "link" : "choose");
  const { name, slug } = draft;
  const [attempted, setAttempted] = useState(false);
  const [created, setCreated] = useState<CreatedWorkspace | null>(null);
  const [slugConflict, setSlugConflict] = useState(false);
  const [joinLink, setJoinLink] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinTarget, setJoinTarget] = useState<JoinTarget | null>(null);
  // 참여 걸음을 어디서 들어왔나: 「초대로 참여」 칸에서 / 받은 링크의 확인 걸음에서. 「뒤로」가 그리 돌아간다.
  const [joinOrigin, setJoinOrigin] = useState<"join" | "link">(initialLink ? "link" : "join");
  // 「계속」이 넘어갈 주소에 닿는지 보는 동안(로그아웃 전). 걸음을 되돌리거나 창이 닫히면 늦게 온 답을 버린다.
  const [joinChecking, setJoinChecking] = useState(false);
  const joinCheckRef = useRef(0);
  // 창 안에서 계정을 더하는 칸들(이미 계정이 있어요 · 들어가기 · 초대로 참여)의 입력. 비밀번호는 이 패널에만 산다.
  const [signInWorkspace, setSignInWorkspace] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  // 「들어가기」를 열 때 명부에서 이메일을 알았나. 그 순간에 한 번 정하고, 명부가 나중에 바뀌어도 칸 모양은 그대로다.
  const [enterEmailKnown, setEnterEmailKnown] = useState(false);
  const [fieldError, setFieldError] = useState<{ field: "email" | "password"; text: string } | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      joinCheckRef.current += 1;
    };
  }, []);
  const nameRef = useRef<HTMLInputElement>(null);
  const slugRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const joinFormRef = useRef<HTMLFormElement>(null);
  const joinInputRef = useRef<HTMLInputElement>(null);
  const accountFormRef = useRef<HTMLFormElement>(null);
  const signInWorkspaceRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const joinCardRef = useRef<HTMLButtonElement>(null);
  const signInCardRef = useRef<HTMLButtonElement>(null);
  const createCardRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const linkRef = useRef<HTMLDivElement>(null);
  const createdRef = useRef<HTMLDivElement>(null);
  const createdHeadlineId = useId();
  const createdNoticeId = useId();
  const confirmTargetId = useId();
  const linkTargetId = useId();
  // 걸음을 옮길 때 초점이 갈 자리. 렌더가 끝난 뒤(그 자리가 마운트된 뒤) 옮긴다.
  const [pendingFocus, setPendingFocus] = useState<
    | "name"
    | "join"
    | "confirm"
    | "link"
    | "sign-in-workspace"
    | "email"
    | "password"
    | "create-card"
    | "join-card"
    | "sign-in-card"
    | null
  >(initialLink ? "link" : null);

  useEffect(() => {
    if (!pendingFocus) return;
    const node = {
      name: nameRef.current,
      join: joinInputRef.current,
      confirm: confirmRef.current,
      link: linkRef.current,
      "sign-in-workspace": signInWorkspaceRef.current,
      email: emailRef.current,
      password: passwordRef.current,
      "create-card": createCardRef.current,
      "join-card": joinCardRef.current,
      "sign-in-card": signInCardRef.current,
    }[pendingFocus];
    if (!node) return;
    node.focus({ preventScroll: true });
    setPendingFocus(null);
  }, [pendingFocus, step]);

  // 만든 직후 초점이 완료 묶음으로 간다. 눌렀던 「워크스페이스 만들기」는 사라졌고, 이름이 낭독되고
  // 그다음 Tab이 「나중에 들어가기」 · 「들어가기」다.
  useEffect(() => {
    if (created && step === "create") createdRef.current?.focus({ preventScroll: true });
  }, [created, step]);

  const create = useMutation({
    mutationFn: () => createWorkspace(normalizeSlug(slug), name.trim()),
    onSuccess: (result) => {
      setCreated(result);
      setDraft(EMPTY_DRAFT);
      setAttempted(false);
    },
    onError: (error) => {
      // A taken slug is a request to change the slug, so the caret goes there;
      // every other rejection is stated whole (권한 → notice below, 네트워크 →
      // inline). The unique index is the only race-free answer, so the conflict
      // is handled here rather than pre-checked.
      if (isSlugConflict(error)) {
        setSlugConflict(true);
        slugRef.current?.focus();
      }
    },
  });

  const nameIssue = workspaceNameError(name);
  const slugIssue = slugError(slug);

  // A rule is only worth stating once the reader has done something it applies
  // to: an untouched empty field is a field, not a mistake.
  const nameError =
    nameIssue !== null && (attempted || name.trim() !== "") ? nameIssue : null;
  const localSlugError =
    slugIssue !== null && (attempted || slug.trim() !== "") ? slugIssue : null;
  const slugFieldError =
    localSlugError ??
    (slugConflict ? formatMessage("workspace.create.slugConflict") : null);

  const operatorDenied = create.isError && isOperatorDenied(create.error);
  const formError =
    create.isError && !operatorDenied && !isSlugConflict(create.error)
      ? errorMessage(create.error)
      : null;

  const onInput = useCallback(
    (key: "name" | "slug") =>
      (event: React.ChangeEvent<HTMLInputElement>) => {
        setDraft({ ...draft, [key]: event.target.value });
        // Editing the slug invalidates the server's answer about the old one.
        if (key === "slug") setSlugConflict(false);
      },
    [draft, setDraft]
  );

  function goTo(next: Step, focus: typeof pendingFocus) {
    setStep(next);
    setPendingFocus(focus);
  }

  /** 계정을 더하는 칸의 입력과 거절을 비운다. 비밀번호는 걸음을 떠나면 남기지 않는다. */
  function clearAccountForm() {
    setPassword("");
    setDisplayName("");
    setFieldError(null);
    setAddError(null);
  }

  function backToChoose(from: "create" | "join" | "sign-in") {
    // 걸음을 되돌려도 만들기 초안은 provider에 남는다. 참여 칸은 비운다(코드를 실을 수 있다).
    if (from === "join") {
      joinCheckRef.current += 1;
      setJoinChecking(false);
      setJoinLink("");
      setJoinError(null);
      setJoinTarget(null);
    }
    if (from === "sign-in") {
      clearAccountForm();
      setSignInWorkspace("");
      setEmail("");
    }
    goTo(
      "choose",
      from === "create" ? "create-card" : from === "join" ? "join-card" : "sign-in-card"
    );
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (create.isPending || offline) return;
    if (nameIssue !== null || slugIssue !== null) {
      // Land the caret on the field that has to change. 이름 comes first when
      // both are wrong: it is the field the form starts on.
      (nameIssue !== null ? nameRef : slugRef).current?.focus();
      return;
    }
    setCreated(null);
    create.mutate();
  }

  /**
   * 고른 참여 대상을 다음 걸음으로 보낸다. 지금 서버의 초대는 창 안의 참여 칸으로(로그아웃 없음, ADR-0227 D8 ②).
   * 다른 서버는 이 칸 앞의 동작 그대로다: 웹은 새 탭 확인, 데스크탑은 닿는지 본 뒤 복사 · 로그아웃 확인(I-15).
   */
  async function routeJoinTarget(target: JoinTarget, origin: "join" | "link") {
    setJoinOrigin(origin);
    // 지금 붙어 있는 서버의 주소만 넣으면 더할 것이 없다: 이 서버의 다른 워크스페이스는 「이미 계정이 있어요」의 일이다.
    if (target.kind === "server" && isSameServer(target.serverUrl, absoluteApiBase())) {
      setJoinError(formatMessage("workspace.add.joinSameServer"));
      if (origin === "join") joinInputRef.current?.focus();
      return;
    }
    setJoinError(null);
    if (
      target.kind === "invite" &&
      (target.serverUrl === "" || isSameServer(target.serverUrl, absoluteApiBase()))
    ) {
      // 이 서버의 초대는 칸을 쓴다: 아홉 칸이 다 찼으면 보내기 전에 여기서 멈추고 까닭을 말한다.
      if (accountSlotsFull()) {
        setJoinError(formatMessage("workspace.switch.reauthSlotsFull"));
        if (origin === "join") joinInputRef.current?.focus();
        return;
      }
      clearAccountForm();
      setEmail("");
      setJoinTarget(target);
      goTo("join-account", "email");
      return;
    }
    // 웹에서 다른 출처의 서버: 이 페이지의 CSP가 그 서버로의 fetch를 막는다. 확인도 로그아웃도 하지 않고
    // 확인 걸음에서 그 주소를 브라우저로 연다(지금 워크스페이스는 그대로).
    if (opensInBrowser(target, IS_TAURI, absoluteApiBase())) {
      // 방어선: 첫 판정(`classifyEntry`)이 http(s)가 아닌 주소를 이미 걸러서 여기는 닿지 않는다. 그래도 오면 링크를
      // 세우지 않고, 같은 판정(`normalizeServerUrl`)의 문장으로 멈춘다(따로 둔 사전 문장 없음, #5785 r3 L4).
      if (browserOpenHref(target) === null) {
        const checked = normalizeServerUrl(target.serverUrl);
        setJoinError(checked.ok ? null : checked.message);
        if (origin === "join") joinInputRef.current?.focus();
        return;
      }
      setJoinTarget(target);
      goTo("confirm", "confirm");
      return;
    }
    if (target.serverUrl !== "") {
      // 로그아웃은 되돌릴 수 없다: 닿지 않는 주소로는 가지 않는다(오타·꺼진 서버).
      const check = (joinCheckRef.current += 1);
      setJoinChecking(true);
      const reachable = await probeServerReachable(target.serverUrl);
      if (check !== joinCheckRef.current) return;
      setJoinChecking(false);
      if (!reachable) {
        setJoinError(
          formatMessage("workspace.add.joinUnreachable", {
            server: serverLabel(target.serverUrl),
          })
        );
        if (origin === "join") joinInputRef.current?.focus();
        return;
      }
    }
    setJoinTarget(target);
    goTo("confirm", "confirm");
  }

  async function submitJoin(event: React.FormEvent) {
    event.preventDefault();
    if (offline || joinChecking) return;
    // 로그인 화면의 첫 칸과 같은 판정이다: 여기서 받은 것을 로그인 화면이 거절하는 일이 없다.
    const result = joinTargetFromEntry(classifyEntry(joinLink));
    if (!result.ok) {
      setJoinError(
        result.reason === "invalid"
          ? failureMessageText(formatMessage, result.message)
          : formatMessage(
              result.reason === "empty"
                ? "workspace.add.joinEmpty"
                : "workspace.add.joinClaim"
            )
      );
      joinInputRef.current?.focus();
      return;
    }
    await routeJoinTarget(result.target, "join");
  }

  /**
   * 계정을 창 안에서 더한다(ADR-0227 D8 · I-8). 지금 계정은 성공할 때까지 그대로다: 실패하면 칸도 화면도
   * 그대로이고 까닭을 이 창이 말한다. 성공하면 이 탭의 칸이 바뀌는 그 순간 전환 상태로 올라가(`beginWorkspaceAdd`)
   * 셸이 내려가고, 새 워크스페이스가 열린다. 이미 이 기기에 든 계정이면 늘지 않고 그 계정으로 바뀐다.
   */
  async function runAdd(
    perform: () => Promise<AddAccountResult>,
    targetLabel: string,
    failureCopy: (cause: unknown) => ConnectFailure,
    recordFirstRun: (added: LoginResponse) => void = recordLoginFirstRun
  ) {
    if (addingRef.current || offline) return;
    setFieldError(null);
    setAddError(null);
    if (email.trim() === "") {
      setFieldError({ field: "email", text: formatMessage("auth.field.emailRequired") });
      setPendingFocus("email");
      return;
    }
    if (password === "") {
      setFieldError({ field: "password", text: formatMessage("auth.field.passwordRequired") });
      setPendingFocus("password");
      return;
    }
    const fromSlot = getCurrentSlot();
    if (!beginWorkspaceAdd({ fromSession: session, fromSlot, targetLabel })) return;
    addingRef.current = true;
    setAdding(true);
    // 첫 실행 표지는 새 칸이 채택된 그 순간에만 찍는다(칸이 바뀐 뒤, 새 화면이 그려지기 전). 실패 · 칸 없음 ·
    // 이미 든 계정으로 바뀌기만 한 경우는 이 알림이 없어 아무것도 찍지 않는다.
    const stopFirstRun = subscribeAccountAdded(({ session: added }) => recordFirstRun(added));
    try {
      const result = await perform();
      if (!mountedRef.current) return;
      if (result.kind === "existing" && result.slot === fromSlot) {
        // 지금 보고 있는 그 계정이다: 늘지도 바뀌지도 않는다.
        onOpenChange(false);
        return;
      }
      if (result.kind === "full" || result.kind === "replace-needs-confirmation") {
        setPassword("");
        setAddError(
          formatMessage(
            result.kind === "full"
              ? "workspace.switch.reauthSlotsFull"
              : "workspace.switch.reauthReplaceBlocked"
          )
        );
        setPendingFocus("password");
        return;
      }
      // 더했거나(타일 +1) 이미 든 다른 계정으로 바뀌는 중이다. 셸은 이미 내려가는 중이다.
      onOpenChange(false);
    } catch (cause) {
      if (!mountedRef.current) return;
      setAddError(failureMessageText(formatMessage, failureCopy(cause).message));
      // 비밀번호는 거절된 뒤에 남기지 않는다(#2809). 서버가 판정하지 않은 실패(응답 없음 · 오프라인)는 입력을 둔다.
      if (cause instanceof ApiError && cause.status === 401) {
        setPassword("");
        setPendingFocus("password");
      }
    } finally {
      stopFirstRun();
      endWorkspaceAdd();
      addingRef.current = false;
      if (mountedRef.current) setAdding(false);
    }
  }

  function submitAccount(event: React.FormEvent) {
    event.preventDefault();
    if (step === "join-account") {
      const target = joinTarget;
      if (!target || target.kind !== "invite") return;
      void runAdd(
        () =>
          addAccountByInvite({
            code: target.inviteCode,
            email,
            password,
            displayName: displayName.trim() === "" ? undefined : displayName,
          }),
        "",
        joinFailureCopy,
        recordInviteFirstRun
      );
      return;
    }
    if (step === "enter") {
      if (!created) return;
      // 들어가는 곳은 방금 만든 그 워크스페이스다. 서버에 보내는 것은 ID(이름 로그인 스위치와 무관하게 늘 받는 꼴).
      void runAdd(
        () => addAccount({ email, password, workspace: created.workspaceId }),
        created.name,
        signInFailureCopy
      );
      return;
    }
    const workspace = signInWorkspace.trim();
    void runAdd(
      () => addAccount({ email, password, workspace: workspace === "" ? undefined : workspace }),
      workspace,
      signInFailureCopy
    );
  }

  function startEnter() {
    if (!created) return;
    clearAccountForm();
    // 채워 두는 값은 서버 주소 · 워크스페이스 · 이메일뿐이다(ADR-0227 D8 · O-3). 비밀번호는 싣지 않는다.
    const known = self?.email?.trim() ?? "";
    setEmail(known);
    setEnterEmailKnown(known !== "");
    goTo("enter", known === "" ? "email" : "password");
  }

  /** ↑/↓가 첫 장의 카드 사이를 오간다. Tab 순서는 그대로다(모두 평범한 단추). */
  function onCardKey(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const cards = [joinCardRef.current, signInCardRef.current, createCardRef.current];
    const at = cards.indexOf(event.currentTarget);
    const next = cards[(at + (event.key === "ArrowDown" ? 1 : cards.length - 1)) % cards.length];
    next?.focus();
  }

  const inCreate = step === "create";
  const openHref =
    joinTarget && opensInBrowser(joinTarget, IS_TAURI, absoluteApiBase())
      ? browserOpenHref(joinTarget)
      : null;
  // 데스크탑의 다른 서버: 넘기지 않는다. 로그인 화면이 받는 모양의 링크를 보여 주고 복사하게 한다(#5785).
  const pasteLink =
    joinTarget && pastesAfterLogout(joinTarget, IS_TAURI, absoluteApiBase())
      ? (browserOpenHref(joinTarget) ?? joinLink.trim())
      : null;
  const currentServer = serverLabel(absoluteApiBase());
  const keepsCurrent = formatMessage("workspace.add.accountBody", { server: currentServer });
  const title =
    step === "create"
      ? formatMessage("workspace.add.createTitle")
      : step === "join" || step === "join-account"
        ? formatMessage("workspace.add.joinTitle")
        : step === "sign-in"
          ? formatMessage("workspace.add.signInTitle")
          : step === "enter"
            ? formatMessage("workspace.add.enterTitle", { name: created?.name ?? "" })
            : step === "link"
              ? formatMessage("workspace.add.linkTitle")
              : step === "confirm"
                ? formatMessage(
                    pasteLink ? "workspace.add.joinPasteTitle" : "workspace.add.joinOpenTitle"
                  )
                : formatMessage("workspace.add.title");
  const description =
    created && step === "create" ? (
      <span
        id={createdNoticeId}
        className="break-keep"
        data-testid="add-workspace-created-notice"
      >
        {formatMessage("workspace.add.createdGuide")}
      </span>
    ) : step === "create" ? (
      formatMessage("workspace.create.lead")
    ) : step === "join" ? (
      formatMessage(IS_TAURI ? "workspace.add.joinLead" : "workspace.add.joinLeadWeb")
    ) : step === "sign-in" || step === "enter" || step === "join-account" ? (
      keepsCurrent
    ) : step === "link" ? (
      formatMessage("workspace.add.linkBody")
    ) : step === "confirm" ? (
      formatMessage(pasteLink ? "workspace.add.joinPasteBody" : "workspace.add.joinOpenBody")
    ) : (
      formatMessage("workspace.add.lead")
    );

  const openTargetSentence =
    joinTarget && openHref
      ? formatMessage(
          joinTarget.kind === "invite" ? "workspace.add.joinOpenInvite" : "workspace.add.joinOpenServer",
          { server: serverLabel(joinTarget.serverUrl) }
        )
      : "";
  const linkTarget = initialLink ?? null;
  const linkSentence = !linkTarget
    ? ""
    : linkTarget.kind === "server"
      ? formatMessage("workspace.add.linkTargetServer", { server: serverLabel(linkTarget.serverUrl) })
      : formatMessage("workspace.add.linkTargetInvite", {
          server:
            linkTarget.serverUrl === "" ? currentServer : serverLabel(linkTarget.serverUrl),
        });
  const isAccountStep = step === "sign-in" || step === "enter" || step === "join-account";
  // 받은 링크가 이 창 안에서 계정을 더하는 링크인가(지금 서버의 초대). 칸이 다 찼으면 「계속」을 잠그고 까닭을 말한다.
  const linkAddsHere =
    linkTarget?.kind === "invite" &&
    (linkTarget.serverUrl === "" || isSameServer(linkTarget.serverUrl, absoluteApiBase()));

  /** 계정 칸 하나: 라벨 · 입력 · 그 아래 설명이나 거절 한 줄(`WorkspaceDialogField`). */
  function accountField(
    field: "email" | "password",
    input: { hint: string; autoComplete: string }
  ) {
    const id = field === "email" ? "add-workspace-email" : "add-workspace-password";
    const error = fieldError?.field === field ? fieldError.text : null;
    return (
      <WorkspaceDialogField
        label={formatMessage(field === "email" ? "auth.field.email" : "auth.field.password")}
        htmlFor={id}
        hint={input.hint}
        error={error}
      >
        <Input
          id={id}
          ref={field === "email" ? emailRef : passwordRef}
          name={field}
          type={field === "email" ? "email" : "password"}
          value={field === "email" ? email : password}
          onChange={(event) => {
            if (field === "email") setEmail(event.target.value);
            else setPassword(event.target.value);
            if (fieldError?.field === field) setFieldError(null);
          }}
          autoComplete={input.autoComplete}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          disabled={adding}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : `${id}-hint`}
          data-testid={id}
        />
      </WorkspaceDialogField>
    );
  }

  return (
    <DialogContent
      opener={opener}
      data-testid="add-workspace-dialog"
      data-step={step}
      // 받은 링크로 열렸으면 첫 초점은 단추가 아니라 확인 묶음이다(Enter 한 번이 고르지 않은 일을 내지 않게).
      onOpenAutoFocus={(event) => {
        if (step !== "link") return;
        event.preventDefault();
        linkRef.current?.focus({ preventScroll: true });
      }}
      onKeyDown={(event) => {
        // ⌘↵ = 다이얼로그 기본 액션 (R-1 5장), from anywhere in the panel
        // including the trailing action row. 확인 걸음(로그아웃 · 받은 링크)은 기본 액션이 아니다:
        // 되돌릴 수 없는 일, 사람이 고르지 않은 일을 단축키 하나로 내지 않는다.
        if (!PRIMARY_ACTION_SHORTCUT.matches(event)) return;
        if (step === "create" && !created) {
          event.preventDefault();
          formRef.current?.requestSubmit();
        } else if (step === "join") {
          event.preventDefault();
          joinFormRef.current?.requestSubmit();
        } else if (isAccountStep) {
          event.preventDefault();
          accountFormRef.current?.requestSubmit();
        }
      }}
      // 만드는 중 · 더하는 중에는 물론이고, 완료 패널이 떠 있는 동안에도 Esc와 바깥 클릭으로 닫히지 않는다:
      // 「들어가기」는 그 패널에만 있다. 나가는 길은 이름 붙은 「나중에 들어가기」다.
      onEscapeKeyDown={(event) => {
        if (create.isPending || adding || (created && step === "create")) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (create.isPending || adding || (created && step === "create")) event.preventDefault();
      }}
    >
      <div className="flex flex-col gap-1 border-b border-line p-4">
        <DialogTitle className="break-keep text-display">
          {title}
        </DialogTitle>
        {/* 고정 머리라 스크롤 상자 밖이고, 어떤 창 높이에서도 보인다. */}
        <DialogDescription className="break-keep">{description}</DialogDescription>
      </div>

      {step === "choose" ? (
        <>
          <div
            className="flex min-h-0 flex-col gap-2 overflow-y-auto p-4"
            data-testid="add-workspace-choices"
          >
            {/* 아홉 칸이 다 찼다: 「이미 계정이 있어요」는 숨기지 않고 까닭과 함께 잠긴다. 「초대로 참여」는 열려 있다(다른
                서버의 옛 길은 칸을 쓰지 않고, 이 서버의 초대는 링크를 넣은 뒤 멈춘다). 만들기는 칸을 쓰지 않는다. */}
            {slotsFull && (
              <InlineBanner
                tone="neutral"
                message={formatMessage("workspace.switch.reauthSlotsFull")}
                testId="add-workspace-full"
              />
            )}
            <ChoiceCard
              icon={LinkIcon}
              title={formatMessage("workspace.add.joinTitle")}
              lead={formatMessage(IS_TAURI ? "workspace.add.joinLead" : "workspace.add.joinLeadWeb")}
              onChoose={() => {
                setJoinOrigin("join");
                goTo("join", "join");
              }}
              buttonRef={joinCardRef}
              onKeyDown={onCardKey}
              testId="add-workspace-choose-join"
            />
            <ChoiceCard
              icon={LogIn}
              title={formatMessage("workspace.add.signInTitle")}
              lead={formatMessage(
                slotsFull ? "workspace.switch.reauthSlotsFull" : "workspace.add.signInLead"
              )}
              unavailable={slotsFull}
              onChoose={() => {
                clearAccountForm();
                goTo("sign-in", "sign-in-workspace");
              }}
              buttonRef={signInCardRef}
              onKeyDown={onCardKey}
              testId="add-workspace-choose-sign-in"
            />
            <ChoiceCard
              icon={Plus}
              title={formatMessage("workspace.add.createTitle")}
              lead={formatMessage(
                confirmedNonOperator
                  ? "workspace.add.createLeadNotOperator"
                  : "workspace.add.createLead"
              )}
              unavailable={confirmedNonOperator}
              onChoose={() => goTo("create", "name")}
              buttonRef={createCardRef}
              onKeyDown={onCardKey}
              testId="add-workspace-choose-create"
            />
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-line p-4">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onOpenChange(false)}
              data-testid="add-workspace-cancel"
            >
              {formatMessage("workspace.add.cancel")}
            </Button>
          </div>
        </>
      ) : step === "link" ? (
        <>
          {/* 로그인한 채 받은 링크(ADR-0227 D8 · I-9): 이 걸음은 아무것도 더하거나 바꾸지 않는다. 「계속」을 눌러야
              참여 걸음으로 간다. 초점은 단추가 아니라 이 묶음으로 온다(Enter 한 번이 고르지 않은 일을 내지 않게). */}
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
            {slotsFull && linkAddsHere && (
              <InlineBanner
                tone="neutral"
                message={formatMessage("workspace.switch.reauthSlotsFull")}
                testId="add-workspace-full"
              />
            )}
            <div
              ref={linkRef}
              tabIndex={-1}
              role="group"
              aria-label={title}
              aria-describedby={linkTargetId}
              className="flex flex-col gap-2 rounded-lg border border-line p-3 focus-visible:focus-ring"
              data-testid="add-workspace-link-confirm"
            >
              <p
                id={linkTargetId}
                className="break-all text-body text-ink"
                data-testid="add-workspace-link-target"
              >
                {linkSentence}
              </p>
              {joinError && (
                <p className="text-meta text-danger" role="alert" data-testid="add-workspace-link-error">
                  {joinError}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-line p-4">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onOpenChange(false)}
              data-testid="add-workspace-link-cancel"
            >
              {formatMessage("workspace.add.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={offline || joinChecking || (slotsFull && linkAddsHere)}
              aria-busy={joinChecking || undefined}
              onClick={() => {
                if (linkTarget) void routeJoinTarget(linkTarget, "link");
              }}
              data-testid="add-workspace-link-continue"
            >
              {joinChecking
                ? formatMessage("workspace.add.joinChecking")
                : formatMessage("workspace.add.joinNext")}
            </Button>
          </div>
        </>
      ) : step === "join" ? (
        <>
          {offline && (
            <InlineBanner
              tone="neutral"
              message={<BlockedReason frame="doThisLater" />}
              testId="add-workspace-join-offline"
            />
          )}
          <form
            id={JOIN_FORM_ID}
            ref={joinFormRef}
            onSubmit={submitJoin}
            className="flex min-h-0 flex-col gap-4 overflow-y-auto p-4"
          >
            <WorkspaceDialogField
              label={formatMessage("workspace.add.joinField")}
              htmlFor="add-workspace-join-link"
              hint={formatMessage("workspace.add.joinHint")}
              error={joinError}
            >
              <Input
                id="add-workspace-join-link"
                ref={joinInputRef}
                name="join-link"
                value={joinLink}
                onChange={(event) => {
                  setJoinLink(event.target.value);
                  setJoinError(null);
                }}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={joinError ? true : undefined}
                aria-describedby={
                  joinError
                    ? "add-workspace-join-link-error"
                    : "add-workspace-join-link-hint"
                }
                data-testid="add-workspace-join-link"
              />
            </WorkspaceDialogField>
          </form>
          <div className="flex items-center justify-end gap-2 border-t border-line p-4">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => backToChoose("join")}
              data-testid="add-workspace-back"
            >
              {formatMessage("workspace.add.back")}
            </Button>
            <Button
              type="submit"
              form={JOIN_FORM_ID}
              size="sm"
              disabled={offline || joinChecking}
              aria-busy={joinChecking || undefined}
              data-testid="add-workspace-join-next"
            >
              {joinChecking
                ? formatMessage("workspace.add.joinChecking")
                : formatMessage("workspace.add.joinNext")}
            </Button>
          </div>
        </>
      ) : isAccountStep ? (
        <>
          {offline && (
            <InlineBanner
              tone="neutral"
              message={<BlockedReason frame="doThisLater" />}
              testId="add-workspace-account-offline"
            />
          )}
          <form
            id={ACCOUNT_FORM_ID}
            ref={accountFormRef}
            onSubmit={submitAccount}
            className="flex min-h-0 flex-col gap-4 overflow-y-auto p-4"
            data-testid="add-workspace-account-form"
          >
            {step === "enter" && created ? (
              // 채워 둔 값은 고칠 칸이 아니라 읽는 줄이다(X8): 들어갈 곳과 그 서버. 이메일은 알면 줄, 모르면 칸.
              <KeyValueRows
                rows={[
                  {
                    key: formatMessage("workspace.add.slugLabel"),
                    value: (
                      <span className="font-mono text-meta text-ink" data-testid="add-workspace-enter-slug">
                        {created.slug}
                      </span>
                    ),
                  },
                  {
                    key: formatMessage("workspace.add.serverLabel"),
                    value: (
                      <span className="break-all text-meta text-ink" data-testid="add-workspace-enter-server">
                        {currentServer}
                      </span>
                    ),
                  },
                  ...(enterEmailKnown
                    ? [
                        {
                          key: formatMessage("auth.field.email"),
                          value: (
                            <span className="break-all text-meta text-ink" data-testid="add-workspace-enter-email">
                              {email}
                            </span>
                          ),
                        },
                      ]
                    : []),
                ]}
              />
            ) : null}
            {step === "sign-in" && (
              <WorkspaceDialogField
                label={formatMessage(LOGIN_WORKSPACE_ID_LABEL_KEY)}
                htmlFor="add-workspace-sign-in-workspace"
                hint={formatMessage("workspace.add.workspaceHint")}
                error={null}
              >
                <Input
                  id="add-workspace-sign-in-workspace"
                  ref={signInWorkspaceRef}
                  name="workspace"
                  value={signInWorkspace}
                  onChange={(event) => setSignInWorkspace(event.target.value)}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={adding}
                  placeholder={formatMessage("auth.signIn.workspacePlaceholder")}
                  aria-describedby="add-workspace-sign-in-workspace-hint"
                  data-testid="add-workspace-sign-in-workspace"
                />
              </WorkspaceDialogField>
            )}
            {(step !== "enter" || !enterEmailKnown) &&
              accountField("email", {
                hint:
                  step === "join-account"
                    ? formatMessage("workspace.add.joinEmailHint")
                    : formatMessage("workspace.add.emailHint"),
                autoComplete: "username",
              })}
            {accountField("password", {
              hint:
                step === "enter"
                  ? formatMessage("workspace.add.enterPasswordHint")
                  : step === "join-account"
                    ? formatMessage("workspace.add.joinPasswordHint")
                    : formatMessage("workspace.add.passwordHint"),
              autoComplete: step === "join-account" ? "new-password" : "current-password",
            })}
            {step === "join-account" && (
              <WorkspaceDialogField
                label={formatMessage("auth.join.displayName")}
                htmlFor="add-workspace-display-name"
                hint={formatMessage("auth.join.displayNameHint")}
                error={null}
              >
                <Input
                  id="add-workspace-display-name"
                  name="display-name"
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  autoComplete="name"
                  disabled={adding}
                  aria-describedby="add-workspace-display-name-hint"
                  data-testid="add-workspace-display-name"
                />
              </WorkspaceDialogField>
            )}
            {addError && (
              <p className="text-meta text-danger" role="alert" data-testid="add-workspace-account-error">
                {addError}
              </p>
            )}
          </form>
          <div className="flex items-center justify-end gap-2 border-t border-line p-4">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={adding}
              onClick={() => {
                if (step === "sign-in") {
                  backToChoose("sign-in");
                } else if (step === "enter") {
                  clearAccountForm();
                  goTo("create", null);
                } else if (joinOrigin === "link") {
                  clearAccountForm();
                  goTo("link", "link");
                } else {
                  clearAccountForm();
                  goTo("join", "join");
                }
              }}
              data-testid="add-workspace-account-back"
            >
              {formatMessage("workspace.add.back")}
            </Button>
            {/* 진행 중은 비활성이 아니라 바쁜 것이다(만들기와 같은 규율). 오프라인은 진짜 할 수 없는 일이라 disabled. */}
            <Button
              type="submit"
              form={ACCOUNT_FORM_ID}
              size="sm"
              disabled={offline}
              aria-busy={adding || undefined}
              data-testid="add-workspace-account-submit"
            >
              {adding && <Loader2 aria-hidden="true" className="spinner-busy" />}
              {adding
                ? formatMessage("auth.signIn.submitting")
                : formatMessage(
                    step === "join-account" ? "workspace.add.joinSubmit" : "auth.signIn.submit"
                  )}
            </Button>
          </div>
        </>
      ) : step === "confirm" ? (
        <>
          {/* 확인은 이 표면 안의 걸음이다(README §3.4). 다른 서버만 여기에 온다: 웹은 새 탭, 데스크탑은 복사 뒤
              로그아웃(지금 서버의 초대는 창 안의 참여 칸으로 간다). 초점은 위험 단추가 아니라 이 묶음으로 온다. */}
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
            <div
              ref={confirmRef}
              tabIndex={-1}
              role="group"
              aria-label={title}
              aria-describedby={confirmTargetId}
              className="rounded-lg border border-line p-3 focus-visible:focus-ring"
              data-testid="add-workspace-join-confirm"
            >
              {pasteLink ? (
                <span className="@container block min-w-0">
                  <span className="flex min-w-0 flex-col items-start gap-2 @sm:flex-row @sm:items-center">
                    <span
                      id={confirmTargetId}
                      className="min-w-0 select-all break-all font-mono text-meta text-ink"
                      data-testid="add-workspace-join-paste-link"
                    >
                      {pasteLink}
                    </span>
                    <CopyButton
                      value={pasteLink}
                      subject={formatMessage("workspace.add.joinField")}
                      testId="add-workspace-join-paste-copy"
                      className="tap-target"
                    />
                  </span>
                </span>
              ) : (
                <p
                  id={confirmTargetId}
                  className="break-all text-body text-ink"
                  data-testid="add-workspace-join-target"
                >
                  {openTargetSentence}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-line p-4">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() =>
                joinOrigin === "link" ? goTo("link", "link") : goTo("join", "join")
              }
              data-testid="add-workspace-confirm-back"
            >
              {formatMessage("workspace.add.back")}
            </Button>
            {pasteLink ? (
              // 보통의 로그아웃이다: 주소에 링크를 얹지 않는다. 로그인 화면은 지금 서버로 서고, 넘어갈 서버는 사람이 고른다.
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => logout()}
                data-testid="add-workspace-join-signout"
              >
                {formatMessage("workspace.add.joinPasteAction")}
              </Button>
            ) : openHref ? (
              <Button asChild size="sm">
                <a
                  href={openHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => onOpenChange(false)}
                  data-testid="add-workspace-join-open"
                >
                  {formatMessage("workspace.add.joinOpenAction")}
                </a>
              </Button>
            ) : null}
          </div>
        </>
      ) : created ? (
        <>
          {/* 폼 분기와 같은 구조다: 내용은 스크롤 상자 안에, 나가는 길은 상자 밖 바닥에 늘 보인다(design-review
              2차 B1, 실측). 「레일에 타일이 생겼어요」는 두지 않는다: 타일은 들어간 뒤에 생긴다(X8). */}
          <div className="scrollbar-visible flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
            {/* 아홉 칸이 다 찼으면 「들어가기」는 잠기고 그 까닭이 여기 선다(첫 장과 같은 문장). */}
            {slotsFull && (
              <InlineBanner
                tone="neutral"
                message={formatMessage("workspace.switch.reauthSlotsFull")}
                testId="add-workspace-full"
              />
            )}
            {/* `role="status"`가 아니라 이름 붙은 `group`이다: 도착했다는 사실은 초점이 이 묶음에 들어올 때
                이름(헤드라인)으로 말한다(OneTimeSecretCard·웹훅 발급 카드와 같은 규칙). */}
            <div
              ref={createdRef}
              tabIndex={-1}
              role="group"
              aria-labelledby={createdHeadlineId}
              aria-describedby={createdNoticeId}
              className="flex flex-col gap-3 rounded-md border border-ok bg-surface-raised p-4 focus-visible:focus-ring"
              data-testid="add-workspace-created"
            >
              <p id={createdHeadlineId} className="break-keep text-body text-ink">
                {formatMessage("workspace.create.created", {
                  name: created.name,
                })}
              </p>
              <KeyValueRows
                rows={[
                  {
                    key: formatMessage("workspace.add.slugLabel"),
                    value: (
                      <span
                        className="font-mono text-meta text-ink"
                        data-numeric=""
                        data-testid="add-workspace-created-slug"
                      >
                        {created.slug}
                      </span>
                    ),
                  },
                  {
                    key: formatMessage("workspace.add.serverLabel"),
                    value: (
                      <span className="break-all text-meta text-ink" data-testid="add-workspace-created-server">
                        {currentServer}
                      </span>
                    ),
                  },
                ]}
              />
            </div>
          </div>
          {/* 「들어가기」가 이 장의 기본 동작이고, 「나중에 들어가기」가 이름 붙은 출구다. 폰 폭에서 44로 자란다. */}
          <div className="flex items-center justify-end gap-2 border-t border-line p-4">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="tap-target"
              onClick={() => onOpenChange(false)}
              data-testid="add-workspace-done"
            >
              {formatMessage("workspace.add.enterLater")}
            </Button>
            <Button
              type="button"
              size="sm"
              className="tap-target"
              disabled={slotsFull}
              onClick={startEnter}
              data-testid="add-workspace-enter"
            >
              {formatMessage("auth.signIn.submit")}
            </Button>
          </div>
        </>
      ) : inCreate && operatorDenied ? (
        <div className="flex flex-col gap-3 p-4">
          <OperatorNotice
            who={formatMessage("workspace.create.operatorOnly")}
            contact={formatMessage("workspace.add.operatorContact")}
          />
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                create.reset();
                backToChoose("create");
              }}
              data-testid="add-workspace-back"
            >
              {formatMessage("workspace.add.back")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onOpenChange(false)}
              data-testid="add-workspace-close"
            >
              {formatMessage("common.action.close")}
            </Button>
          </div>
        </div>
      ) : (
        <>
          {/* 오프라인이면 만들 수 없다고 말하고 버튼을 잠근다 (R-1 5장): 생성은
              데드라인이 걸린 REST 한 번이라 끊긴 채로 누르면 15초 뒤 실패가
              돌아온다. 설정 화면과 같은 사실을 같은 문장으로 말한다. */}
          {offline && (
            <InlineBanner
              tone="neutral"
              message={<BlockedReason frame="createWorkspaceLater" />}
              testId="add-workspace-offline"
            />
          )}

          <form
            id={FORM_ID}
            ref={formRef}
            onSubmit={submit}
            className="flex min-h-0 flex-col gap-4 overflow-y-auto p-4"
          >
            <WorkspaceDialogField
              label={formatMessage("workspace.create.nameLabel")}
              htmlFor="add-workspace-name"
              hint={formatMessage("workspace.create.nameHint")}
              error={nameError}
            >
              <Input
                id="add-workspace-name"
                ref={nameRef}
                name="name"
                value={name}
                onChange={onInput("name")}
                placeholder={formatMessage("workspace.create.namePlaceholder")}
                autoComplete="off"
                spellCheck={false}
                disabled={create.isPending}
                aria-invalid={nameError ? true : undefined}
                aria-describedby={
                  nameError ? "add-workspace-name-error" : "add-workspace-name-hint"
                }
                data-testid="add-workspace-name"
              />
            </WorkspaceDialogField>

            <WorkspaceDialogField
              label={formatMessage("workspace.create.slugLabel")}
              htmlFor="add-workspace-slug"
              hint={formatMessage("workspace.create.slugHint")}
              error={slugFieldError}
            >
              <Input
                id="add-workspace-slug"
                ref={slugRef}
                name="slug"
                value={slug}
                onChange={onInput("slug")}
                placeholder={formatMessage("workspace.create.slugPlaceholder")}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={create.isPending}
                aria-invalid={slugFieldError ? true : undefined}
                aria-describedby={
                  slugFieldError
                    ? "add-workspace-slug-error"
                    : "add-workspace-slug-hint"
                }
                data-testid="add-workspace-slug"
              />
            </WorkspaceDialogField>

            {formError && (
              <p
                className="text-meta text-danger"
                role="alert"
                data-testid="add-workspace-error"
              >
                {formError}
              </p>
            )}
          </form>

          {/* Standard bordered buttons, trailing-aligned, default action last
              (design-taste-web §8). 첫 걸음으로 돌아가는 것이 이 걸음의 「취소」다. */}
          <div className="flex items-center justify-end gap-2 border-t border-line p-4">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={create.isPending}
              onClick={() => backToChoose("create")}
              data-testid="add-workspace-back"
            >
              {formatMessage("workspace.add.back")}
            </Button>
            {/* 진행 중은 비활성이 아니라 바쁜 것이다: 대비를 그대로 두고 버튼 안
                스피너를 켜며 클릭은 submit이 막는다. 오프라인은 반대로 진짜 할 수
                없는 일이라 진짜 disabled고, 이유는 폼 위 배너가 말한다 (채널
                만들기와 같은 규율). */}
            <Button
              type="submit"
              form={FORM_ID}
              size="sm"
              disabled={offline}
              aria-busy={create.isPending || undefined}
              data-testid="add-workspace-submit"
            >
              {create.isPending && (
                <Loader2 aria-hidden="true" className="spinner-busy" />
              )}
              {create.isPending
                ? formatMessage("common.state.creating")
                : formatMessage("workspace.create.submit")}
            </Button>
          </div>
        </>
      )}
    </DialogContent>
  );
}

export function AddWorkspaceDialog({
  open,
  onOpenChange,
  draft,
  setDraft,
  opener,
  initialLink = null,
  linkSeq = 0,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: WorkspaceDraft;
  setDraft: (next: WorkspaceDraft) => void;
  opener?: DialogFocusTarget | null;
  /** 로그인한 채 받은 참여 링크. 있으면 확인 걸음부터 선다(ADR-0227 D8 · I-9). */
  initialLink?: JoinTarget | null;
  /** 새 링크가 올 때마다 오른다: 열려 있던 걸음을 버리고 확인 걸음부터 다시 선다. */
  linkSeq?: number;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* 열려 있는 동안에만 마운트한다: 이전 시도의 성공/거절/attempted와 걸음이 다음
          열기까지 따라오지 않고, 여는 순간의 activeElement가 곧 "무엇이 이걸
          열었나"라 닫을 때 캐럿이 그리로 돌아간다. 카드 메뉴처럼 그 순간
          트리거가 이미 언마운트된 진입점은 `opener`로 명시한다 (H-2).
          초안만 provider에 남아, 이름을 쓰다 바깥을 눌러도 글은 그대로다. */}
      {open && (
        <AddWorkspacePanel
          key={linkSeq}
          draft={draft}
          setDraft={setDraft}
          onOpenChange={onOpenChange}
          opener={opener}
          initialLink={initialLink}
        />
      )}
    </Dialog>
  );
}

/**
 * Holds the one 워크스페이스 추가 dialog for the signed-in shell and hands the
 * rail's [+] the verb that opens it. The open-state rides its own context so the
 * shell's window-level shortcuts can step back over the modal (R2 M4).
 */
export function AddWorkspaceProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<WorkspaceDraft>(EMPTY_DRAFT);
  const [link, setLink] = useState<{ target: JoinTarget; seq: number } | null>(null);
  const openerRef = useRef<DialogFocusTarget | null>(null);
  const openAdd = useCallback((opener?: DialogFocusTarget | null) => {
    openerRef.current = opener ?? null;
    setLink(null);
    setOpen(true);
  }, []);
  // 로그인한 채 받은 참여 링크(웹의 페이지 주소 · 데스크탑의 oort:// 링크, ADR-0227 D8 · I-9): 스스로 더하거나 바꾸거나
  // 덮어쓰지 않는다. 이 창을 확인 걸음으로 열 뿐이고, 사람이 「계속」을 눌러야 참여 걸음으로 간다. 읽는 길은 로그인
  // 화면과 같은 `useJoinPrefill`이다(주소창의 코드는 읽는 순간 지운다).
  const prefill = useJoinPrefill();
  useEffect(() => {
    const target = joinTargetFromSignedInLink(prefill, absoluteApiBase());
    if (!target) return;
    openerRef.current = null;
    setLink((previous) => ({ target, seq: (previous?.seq ?? 0) + 1 }));
    setOpen(true);
  }, [prefill]);
  const onOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (next) return;
    setLink(null);
    const opener = openerRef.current;
    queueMicrotask(() => {
      restoreDialogOpenerFocus(opener);
    });
  }, []);
  return (
    <AddWorkspaceOpenContext.Provider value={openAdd}>
      <AddWorkspaceOpenStateContext.Provider value={open}>
        {children}
      </AddWorkspaceOpenStateContext.Provider>
      <AddWorkspaceDialog
        open={open}
        onOpenChange={onOpenChange}
        draft={draft}
        setDraft={setDraft}
        opener={openerRef.current}
        initialLink={link?.target ?? null}
        linkSeq={link?.seq ?? 0}
      />
    </AddWorkspaceOpenContext.Provider>
  );
}
