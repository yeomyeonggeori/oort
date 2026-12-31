import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Check, Copy, ExternalLink, Hand, LoaderCircle, RefreshCw, X } from "lucide-react";
import {
  LOCAL_HARNESS_IDS,
  type LocalHarnessId,
  type LocalToolProbe,
} from "@momo/core/features/hostedAgents/detect";
import {
  HARNESS_INSTALL_URL,
  HARNESS_LOGIN_COMMAND,
} from "@momo/core/features/onboarding/aiConnect";
import {
  LOGIN_RETRY_KEY,
  LOGIN_TERMINAL_SHOW_KEY,
  loginFailedLineKey,
} from "@momo/core/features/onboarding/harnessLogin";
import {
  localAgentRowActionAria,
  type LocalAgentHarnessRowState,
} from "@momo/core/features/onboarding/localAgentStage";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useClipboardCopy } from "@/design/hooks/useClipboardCopy";
import { ObjetSlot } from "@/design/objet/ObjetSlot";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CONNECT_TOOL_NAME } from "./connectToolName";
import { ConnectToolMark } from "./ConnectToolMark";
import { FIRST_AGENT_HEADING_ID } from "./firstAgent";
import type { ConnectFailure, ConnectRun } from "./harnessLogin/connectRun";
import { ConnectTerminal } from "./harnessLogin/ConnectTerminal";
import type { LoginController } from "./harnessLogin/loginController";
import { useLoginWatch } from "./harnessLogin/useLoginWatch";
import { OnboardingAside } from "./OnboardingAside";
import { useOnboardingFlowSlot } from "./onboardingFlowSlot";

// Reading this as: onboarding (내 컴퓨터의 에이전트 연결, #8091 · 시안 O4 · O4a ~ O4d + 12-30 최종) for
// internal team users on Tauri desktop, density 4/10, motion 2/10.
//
// 한 화면에 카드 하나. 카드는 잇는 순서(`connectRun`)와 서버 · 셸이 알려 준 값만 따라간다:
//   고르기 → 잇는 중(로그인 기다림 · 물음 · 확인) → 막힘 → 남은 걸음 → 연결됐어요.
// 「연결됐어요」는 남은 걸음이 0개일 때만 선다(ADR-0193 D24). 앱이 다시 앞에 와 처음부터 다시
// 읽는 동안에는 곧바로 내려가고, 카드의 자리는 그대로다.

/** 이 도구가 지금 어디까지 이어졌나. `settling`은 다시 읽는 중이라 아직 말하지 않는다. */
export type ToolLink = "none" | "settling" | "steps" | "ready";

export interface AgentConnectViewProps {
  run: ConnectRun;
  probes: readonly LocalToolProbe[] | null;
  scanFailed: boolean;
  onRescan: () => void;
  offline: boolean;
  /** 캡처 자세: 셸 · 서버를 부르지 않는다. */
  still: boolean;
  linkOf: (harness: LocalHarnessId) => ToolLink;
  rowStateOf: (harness: LocalHarnessId) => LocalAgentHarnessRowState;
  remainingOf: (harness: LocalHarnessId) => number;
  /** 연결 상태 안내 띠(오프라인 · 서명 미수용 · 목록 실패). */
  banners: ReactNode;
  /** 남은 걸음 카드. */
  renderSteps: (harness: LocalHarnessId) => ReactNode;
  /** 지금 화면이 다루는 도구. 걸음 카드와 첫 인사가 이 값을 쓴다. */
  onFocusTool: (harness: LocalHarnessId | null) => void;
  /** 카드가 주 단추를 들고 있다. */
  onPrimaryAction: (hasPrimary: boolean) => void;
  onChooseAlias: (harness: LocalHarnessId) => void;
  onOpenGuide: (url: string) => void;
  guideOpenFailed: boolean;
  onContinue: () => void;
  onSkip: () => void;
}

type Tone = "busy" | "ask" | "good" | "bad";

const BADGE = { busy: LoaderCircle, ask: Hand, good: Check, bad: X } as const;

function failureKey(failure: ConnectFailure): PlainMessageKey {
  switch (failure.kind) {
    case "status-unknown":
      return "onboarding.agentConnect.statusUnknown";
    case "not-installed":
      return "onboarding.agentConnect.notInstalled";
    case "alias-taken":
      return "onboarding.localAgent.aliasDialogTaken";
    case "register":
      return failure.errorKey;
    default:
      return loginFailedLineKey(failure.kind);
  }
}

/** 로그인에서 막혔을 때만 사람이 직접 칠 명령이 있다. */
const hasCommand = (failure: ConnectFailure): boolean =>
  failure.kind === "timeout" ||
  failure.kind === "not-logged-in" ||
  failure.kind === "spawn" ||
  failure.kind === "status-unknown";

const inOrder = (ids: readonly LocalHarnessId[]) => LOCAL_HARNESS_IDS.filter((id) => ids.includes(id));

export function AgentConnectView({
  run,
  probes,
  scanFailed,
  onRescan,
  offline,
  still,
  linkOf,
  rowStateOf,
  remainingOf,
  banners,
  renderSteps,
  onFocusTool,
  onPrimaryAction,
  onChooseAlias,
  onOpenGuide,
  guideOpenFailed,
  onContinue,
  onSkip,
}: AgentConnectViewProps) {
  const formatMessage = useFormatMessage();
  const flowSlot = useOnboardingFlowSlot();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const state = useSyncExternalStore(run.subscribe, run.getState, run.getState);
  const [turnedOff, setTurnedOff] = useState<ReadonlySet<LocalHarnessId>>(() => new Set());
  /** 막힌 도구를 두고 「계속」으로 지나왔다. 이어진 도구의 남은 걸음이 다음 카드다. */
  const [passedFailure, setPassedFailure] = useState(false);
  const [openSteps, setOpenSteps] = useState<LocalHarnessId | null>(null);
  const [terminalHidden, setTerminalHidden] = useState(false);

  // ---- 지금 무엇을 보일까 ------------------------------------------------------

  const installed = (id: LocalHarnessId) => probes?.find((probe) => probe.id === id)?.installed === true;
  const links = Object.fromEntries(LOCAL_HARNESS_IDS.map((id) => [id, linkOf(id)])) as Record<LocalHarnessId, ToolLink>;
  // 다시 읽는 동안에도 카드의 꼴은 그대로여야 한다. 직전에 이어져 있던 도구만 기억한다(말은 바로 내린다).
  const wasReadyRef = useRef<Set<LocalHarnessId>>(new Set());
  for (const id of LOCAL_HARNESS_IDS) {
    if (links[id] === "ready") wasReadyRef.current.add(id);
    else if (links[id] !== "settling") wasReadyRef.current.delete(id);
  }
  const standsReady = (id: LocalHarnessId) =>
    links[id] === "ready" || (links[id] === "settling" && wasReadyRef.current.has(id));

  const linkedNow = inOrder(state.order.filter((id) => state.steps[id]?.kind === "linked"));
  const failed = inOrder(state.order.filter((id) => state.steps[id]?.kind === "failed"));
  // 이어졌던 별칭이 그 사이 꺼졌으면(다른 기기에서) 더 따라가지 않는다.
  const followed = linkedNow.filter((id) => links[id] !== "none");
  const showsFailure = !state.active && failed.length > 0 && !passedFailure;
  const stepsFor = state.active || showsFailure
    ? null
    : (followed.find((id) => links[id] === "steps" || (links[id] === "settling" && openSteps === id)) ?? null);

  const found = LOCAL_HARNESS_IDS.filter(installed);
  const allStandReady = found.length > 0 && found.every(standsReady);
  const doneTools = linkedNow.length > 0 ? linkedNow.filter(standsReady) : allStandReady ? found : [];
  const settling = followed.some((id) => links[id] === "settling");

  const scene = state.active
    ? "connecting"
    : showsFailure
      ? "failed"
      : stepsFor !== null
        ? "steps"
        : doneTools.length > 0 && followed.every(standsReady)
          ? "done"
          : settling
            ? "settling"
            : "choose";

  const canPick = (id: LocalHarnessId) => installed(id) && !standsReady(id);
  const picked = LOCAL_HARNESS_IDS.filter((id) => canPick(id) && !turnedOff.has(id));

  // ---- 터미널 ------------------------------------------------------------------

  const current = state.current;
  const currentStep = current === null ? undefined : state.steps[current];
  const failedTool = failed[0] ?? null;
  const failedStep = failedTool === null ? undefined : state.steps[failedTool];
  const failure = failedStep?.kind === "failed" ? failedStep.failure : null;
  const loginStep =
    state.active && (currentStep?.kind === "login" || currentStep?.kind === "registering")
      ? currentStep.controller
      : null;
  const watched: { harness: LocalHarnessId; controller: LoginController } | null =
    scene === "failed" && failedTool !== null && failedStep?.kind === "failed" && failedStep.controller && failure?.kind !== "spawn"
      ? { harness: failedTool, controller: failedStep.controller }
      : current !== null && loginStep !== null
        ? { harness: current, controller: loginStep }
        : null;
  // 한 도구가 끝나고 다음 도구의 로그인이 열릴 때까지 칸을 접었다 펴지 않는다.
  const lastWatchedRef = useRef<typeof watched>(null);
  if (watched !== null) lastWatchedRef.current = watched;
  else if (!state.active) lastWatchedRef.current = null;
  const terminal = watched ?? (state.active ? lastWatchedRef.current : null);
  const login = useLoginWatch(state.active ? loginStep : null);
  const terminalOpen = terminal !== null && !terminalHidden;

  useEffect(() => {
    if (!state.active && scene !== "failed") setTerminalHidden(false);
  }, [scene, state.active]);

  // 칸이 접힐 때 초점이 그 안에 있었으면 제목으로 옮긴다(접힌 뒤 갈 곳을 잃지 않게).
  const terminalOpenRef = useRef(false);
  useEffect(() => {
    const closed = terminalOpenRef.current && !terminalOpen;
    terminalOpenRef.current = terminalOpen;
    if (!closed) return;
    const active = document.activeElement;
    if (active === null || active === document.body || active.closest(".connect-term") !== null) {
      headingRef.current?.focus({ preventScroll: true });
    }
  }, [terminalOpen]);

  // ---- 바깥과 맞추기 -----------------------------------------------------------

  useEffect(() => setOpenSteps(stepsFor), [stepsFor]);
  const focusTool = stepsFor ?? doneTools[0] ?? null;
  useEffect(() => {
    if (focusTool !== null) onFocusTool(focusTool);
  }, [focusTool, onFocusTool]);
  const cardHasPrimary = scene === "failed";
  useEffect(() => {
    onPrimaryAction(cardHasPrimary);
    return () => onPrimaryAction(false);
  }, [cardHasPrimary, onPrimaryAction]);

  // 브라우저나 다른 터미널에서 돌아왔다.
  useEffect(() => {
    if (still) return;
    const onReturn = () => {
      if (document.visibilityState !== "hidden") run.returned();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [run, still]);

  const pickedKey = picked.join(" ");
  const start = useCallback(() => {
    setTerminalHidden(false);
    setPassedFailure(false);
    run.start(pickedKey.split(" ").filter((id): id is LocalHarnessId => id !== ""));
    headingRef.current?.focus({ preventScroll: true });
  }, [pickedKey, run]);
  const retry = (harness: LocalHarnessId) => {
    setTerminalHidden(false);
    setPassedFailure(false);
    run.retry(harness);
    headingRef.current?.focus({ preventScroll: true });
  };
  const cancel = useCallback(() => {
    run.cancel();
    headingRef.current?.focus({ preventScroll: true });
  }, [run]);

  const leftToDo = followed.some((id) => links[id] !== "ready");
  const primary = useCallback(() => {
    if (scene === "choose" && pickedKey !== "" && !offline && !still) start();
    else if (scene === "failed" && leftToDo) setPassedFailure(true);
    else onContinue();
  }, [leftToDo, offline, onContinue, pickedKey, scene, start, still]);
  const back = useCallback(() => {
    if (scene === "choose" || scene === "done") return false;
    cancel();
    return true;
  }, [cancel, scene]);
  // 틀에는 한 번만 맡긴다. 손을 거둘 때마다 틀이 주 단추의 낮춤을 되돌리기 때문이다.
  const handsRef = useRef({ primary, skip: onSkip, back });
  handsRef.current = { primary, skip: onSkip, back };
  useEffect(() => {
    if (flowSlot === null) return;
    flowSlot.setStepActions({
      primary: () => handsRef.current.primary(),
      skip: () => handsRef.current.skip(),
      back: () => handsRef.current.back(),
    });
    return () => flowSlot.setStepActions(null);
  }, [flowSlot]);

  const nothingToDo =
    scene === "choose" && picked.length === 0 && !scanFailed && !LOCAL_HARNESS_IDS.some((id) => links[id] === "steps" || standsReady(id));
  const primaryDisabled = !offline && (scene === "connecting" || scene === "settling" || nothingToDo);
  const skipHidden = scene === "done";
  useEffect(() => {
    flowSlot?.setStepFrame?.({ primaryDisabled, skipKey: "onboarding.readiness.later", skipHidden });
  }, [flowSlot, primaryDisabled, skipHidden]);
  useEffect(() => () => flowSlot?.setStepFrame?.(null), [flowSlot]);

  // ---- 카드 -------------------------------------------------------------------

  const tile = (id: LocalHarnessId, tone: Tone) => {
    const Badge = BADGE[tone];
    return (
      <span
        key={id}
        className="connect-tile"
        data-testid={`local-agent-tool-${id}`}
        data-row-state={rowStateOf(id)}
        aria-hidden="true"
      >
        <ConnectToolMark harness={id} />
        <i className="connect-badge" data-tone={tone}>
          <Badge className={tone === "busy" ? "spinner-busy" : undefined} />
        </i>
      </span>
    );
  };

  const statusCard = (input: {
    testId: string;
    tiles: ReactNode;
    title: string;
    detail?: string;
    actions?: ReactNode;
  }) => (
    <div className="connect-card" data-testid={input.testId}>
      <div className="connect-tiles">{input.tiles}</div>
      <p className="connect-card-title" role="status">
        {input.title}
      </p>
      {input.detail !== undefined && <p className="connect-card-detail">{input.detail}</p>}
      {input.actions !== undefined && <div className="connect-actions">{input.actions}</div>}
    </div>
  );

  const cancelButton = (
    <Button type="button" variant="secondary" size="sm" onClick={cancel} data-testid="agent-connect-cancel">
      {formatMessage("onboarding.agentConnect.cancel")}
    </Button>
  );

  let card: ReactNode;
  if (scene === "connecting" && current !== null) {
    const cli = CONNECT_TOOL_NAME[current];
    const waiting = currentStep?.kind === "login" && login.phase === "waiting";
    const asks = waiting && (login.ask === "permission" || login.ask === "answer");
    card = statusCard({
      testId: "agent-connect-progress",
      tiles: tile(current, asks ? "ask" : "busy"),
      title:
        asks && login.ask === "permission"
          ? formatMessage("onboarding.agentConnect.permission", { cli })
          : asks
            ? formatMessage("onboarding.agentConnect.answer", { cli })
            : waiting
              ? formatMessage("onboarding.agentConnect.login", { cli })
              : login.phase === "checking"
                ? formatMessage("onboarding.agentConnect.checking", { cli })
                : formatMessage("onboarding.agentConnect.connecting", { cli }),
      detail: waiting && login.ask !== null ? formatMessage("onboarding.agentConnect.lookRight") : undefined,
      actions: (
        <>
          {waiting && !asks && (
            <Button
              type="button"
              size="sm"
              onClick={(event) => {
                if (event.detail > 1) return;
                loginStep?.retry();
              }}
              data-testid="agent-connect-reopen-browser"
            >
              {formatMessage("onboarding.agentConnect.reopenBrowser")}
              <ExternalLink aria-hidden="true" />
            </Button>
          )}
          {cancelButton}
        </>
      ),
    });
  } else if (scene === "steps" && stepsFor !== null) {
    card = (
      <div className="connect-steps">
        <span hidden data-testid={`local-agent-tool-${stepsFor}`} data-row-state={rowStateOf(stepsFor)} />
        {renderSteps(stepsFor)}
      </div>
    );
  } else if (scene === "failed" && failedTool !== null && failure !== null) {
    card = statusCard({
      testId: "agent-connect-failed",
      tiles: inOrder([...linkedNow.filter(standsReady), ...failed]).map((id) =>
        tile(id, failed.includes(id) ? "bad" : links[id] === "ready" ? "good" : "busy")
      ),
      title: formatMessage("onboarding.agentConnect.failed", { cli: CONNECT_TOOL_NAME[failedTool] }),
      detail: formatMessage(failureKey(failure)),
      actions: (
        <>
          {failure.kind === "alias-taken" ? (
            <Button
              type="button"
              size="sm"
              disabled={offline}
              onClick={() => onChooseAlias(failedTool)}
              data-testid="agent-connect-choose-alias"
            >
              {formatMessage("onboarding.agentConnect.chooseAlias")}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={offline}
              onClick={() => retry(failedTool)}
              data-testid="agent-connect-retry"
            >
              {formatMessage(LOGIN_RETRY_KEY)}
            </Button>
          )}
          {failedTool !== "codex" && hasCommand(failure) && <CopyCommand command={HARNESS_LOGIN_COMMAND[failedTool]} />}
        </>
      ),
    });
  } else if (scene === "done" || scene === "settling") {
    const tools = scene === "done" ? doneTools : followed;
    const settled = scene === "done" && tools.every((id) => links[id] === "ready");
    card = statusCard({
      testId: settled ? "agent-connect-done" : "agent-connect-settling",
      tiles: tools.map((id) => tile(id, links[id] === "ready" ? "good" : "busy")),
      title: settled
        ? tools.length > 1
          ? formatMessage("onboarding.agentConnect.doneTwo", {
              first: CONNECT_TOOL_NAME[tools[0]!],
              second: CONNECT_TOOL_NAME[tools[1]!],
            })
          : formatMessage("onboarding.agentConnect.doneOne", { cli: CONNECT_TOOL_NAME[tools[0]!] })
        : formatMessage("onboarding.agentConnect.checking", { cli: CONNECT_TOOL_NAME[tools[0]!] }),
      detail: formatMessage("onboarding.agentConnect.doneDetail"),
    });
  } else {
    card = (
      <div
        className="connect-picks"
        role="group"
        aria-label={formatMessage("onboarding.agentConnect.group")}
        data-testid="local-agent-tool-list"
      >
        {LOCAL_HARNESS_IDS.map((id) => {
          const name = CONNECT_TOOL_NAME[id];
          const attrs = { "data-testid": `local-agent-tool-${id}`, "data-row-state": rowStateOf(id) };
          const inside = (
            <>
              <span className="connect-tile" aria-hidden="true">
                <ConnectToolMark harness={id} />
              </span>
              <b>{name}</b>
            </>
          );
          if (probes === null) {
            return (
              <div key={id} className="connect-pick" data-kind="reading" {...attrs}>
                {inside}
                <small>
                  {formatMessage(scanFailed ? "onboarding.access.errorMessage" : "onboarding.access.rescanning")}
                </small>
              </div>
            );
          }
          if (!installed(id)) {
            const guide = formatMessage("onboarding.access.installGuide");
            const aria = localAgentRowActionAria(name, guide);
            return (
              <div key={id} className="connect-pick" data-kind="missing" {...attrs}>
                {inside}
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  aria-label={formatMessage(aria.key, aria.values)}
                  onClick={() => onOpenGuide(HARNESS_INSTALL_URL[id])}
                  data-testid={`local-agent-action-${id}`}
                  data-action="install"
                  data-guide-url={HARNESS_INSTALL_URL[id]}
                >
                  {guide}
                  <ExternalLink aria-hidden="true" />
                </Button>
              </div>
            );
          }
          if (standsReady(id)) {
            return (
              <div key={id} className="connect-pick" data-kind="linked" {...attrs}>
                {inside}
                <small data-tone={links[id] === "ready" ? "ok" : undefined}>
                  {links[id] === "ready" && <Check aria-hidden="true" />}
                  {formatMessage(
                    links[id] === "ready" ? "onboarding.agentConnect.linked" : "onboarding.access.statusChecking"
                  )}
                </small>
              </div>
            );
          }
          return (
            <label key={id} className="connect-pick press" data-kind="found" {...attrs}>
              <input
                type="checkbox"
                className="sr-only"
                checked={picked.includes(id)}
                onChange={(event) => {
                  const on = event.target.checked;
                  setTurnedOff((prev) => new Set(on ? [...prev].filter((one) => one !== id) : [...prev, id]));
                }}
                data-testid={`agent-connect-pick-${id}`}
              />
              {inside}
              {links[id] === "steps" ? (
                <small>
                  {formatMessage("onboarding.readiness.remainingSummary", { count: Math.max(1, remainingOf(id)) })}
                </small>
              ) : (
                <small data-tone="ok">
                  <Check aria-hidden="true" />
                  {formatMessage("onboarding.access.statusInstalled")}
                </small>
              )}
              <i className="connect-tick" aria-hidden="true">
                <Check />
              </i>
            </label>
          );
        })}
      </div>
    );
  }

  const promptFor = (scene === "choose" ? (picked.length > 0 ? picked : LOCAL_HARNESS_IDS) : [failedTool ?? current ?? "claude"])
    .map((id) => CONNECT_TOOL_NAME[id])
    .join(", ");

  return (
    <section
      className="connect-stage"
      data-testid="first-agent-stage"
      data-view={found.length === 0 && probes !== null ? "empty" : "tools"}
      data-scene={scene}
      aria-labelledby={FIRST_AGENT_HEADING_ID}
    >
      {scene === "choose" && <ObjetSlot name="terminal-window" size="large" />}
      <h1
        id={FIRST_AGENT_HEADING_ID}
        ref={headingRef}
        tabIndex={-1}
        className="onboarding-flow-title"
        data-testid={FIRST_AGENT_HEADING_ID}
      >
        {formatMessage("onboarding.agentConnect.title")}
      </h1>
      {banners}
      {card}
      {/* 줄은 늘 자리를 지킨다: 카드가 바뀌어도 가운데 줄이 위아래로 움직이지 않는다. */}
      <div className="connect-hand">
        {terminal !== null && terminalHidden ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-ink-muted"
            onClick={() => setTerminalHidden(false)}
            data-testid="agent-connect-terminal-show"
          >
            {formatMessage(LOGIN_TERMINAL_SHOW_KEY)}
          </Button>
        ) : scene === "choose" && scanFailed ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-ink-muted"
            onClick={onRescan}
            data-testid="local-agent-rescan"
          >
            <RefreshCw aria-hidden="true" />
            {formatMessage("onboarding.access.rescan")}
          </Button>
        ) : scene === "choose" || scene === "connecting" || scene === "failed" ? (
          <CopyPrompt text={formatMessage("onboarding.agentConnect.prompt", { cli: promptFor })} />
        ) : null}
        {guideOpenFailed && scene === "choose" && (
          <p className="text-meta text-danger" role="alert" data-testid="local-agent-guide-open-failed">
            {formatMessage("onboarding.access.guideOpenFailed")}
          </p>
        )}
      </div>

      <OnboardingAside open={terminalOpen}>
        {terminal !== null && (
          <ConnectTerminal
            harness={terminal.harness}
            controller={terminal.controller}
            asking={login.ask !== null}
            onHide={() => setTerminalHidden(true)}
          />
        )}
      </OnboardingAside>
    </section>
  );
}

function CopyCommand({ command }: { command: string }) {
  const formatMessage = useFormatMessage();
  const { copied, copy } = useClipboardCopy(command);
  return (
    <Button type="button" variant="secondary" size="sm" onClick={() => void copy()} data-testid="agent-connect-copy-command">
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {formatMessage(copied ? "onboarding.readiness.copiedCommand" : "onboarding.access.copyCommand")}
    </Button>
  );
}

/**
 * 사람이 자기 터미널에 붙일 글. 비밀이 없고, 이 글만으로는 내 에이전트가 되지 않는다는 한 줄이
 * 복사한 자리에 함께 선다(ADR-0193 D25).
 */
function CopyPrompt({ text }: { text: string }) {
  const formatMessage = useFormatMessage();
  const { copied, copy } = useClipboardCopy(text);
  const [said, setSaid] = useState<PlainMessageKey | null>(null);
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="text-ink-muted"
        onClick={() =>
          void copy().then((ok) =>
            setSaid(ok ? "onboarding.agentConnect.promptCopied" : "onboarding.access.copyFailed")
          )
        }
        data-testid="agent-connect-copy-prompt"
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {formatMessage("onboarding.access.copyPrompt")}
      </Button>
      <p className="connect-said" role="status">
        {said !== null && formatMessage(said)}
      </p>
    </>
  );
}
