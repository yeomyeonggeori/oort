import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { ArrowRight, AtSign, Info, Link2, Lock, RefreshCw } from "lucide-react";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogNote,
  DialogTitle,
} from "@/design/ui/dialog";
import { InlineBanner } from "@/features/common/States";
import { channelPath } from "@/features/inbox/anchor";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { upsertChannel } from "@momo/core/features/directory/model";
import { hostedOauthChecker } from "@momo/core/features/hostedAgents/api";
import type { externalAgentEntry } from "@momo/core/features/hostedAgents/entry";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import { hostedOauthPollDelay, hostedOauthWizard } from "@momo/core/features/hostedAgents/oauthWizard";
import { memberFor } from "@momo/core/features/workspace/directory";
import { openDirectMessage, uuidEq, type Channel } from "@momo/core/lib/api";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";

// =============================================================================
// 주소 연결(OAuth) 만들기의 뒤 세 장 (ADR-0162 증보 11 OA1 · P1, 시안 12-11 2판 X-3 · X-4 · X-5).
//
// 걸음은 코어 `hostedOauthWizard`가, 되묻는 간격은 코어 `hostedOauthPollDelay`가 정한다(5초, 상한은 기한).
// 스스로 도는 확인과 「지금 확인」은 연결 하나에 하나인 코어 `hostedOauthChecker`를 함께 써서
// 겹쳐 눌러도 요청은 하나다. 창이 닫히면(이 훅이 내려가면) · 창이 가려지면 요청은 0이다.
// =============================================================================

type Address = "copy" | "copied" | undefined;
export type OauthWatch = ReturnType<typeof useOauthWatch>;
/** 스스로 도는 확인이 이만큼 잇달아 실패해야 「불러오지 못했어요」 장이 선다(5초 확인 한 번의 흔들림으로 장이 바뀌지 않게). */
const OAUTH_AUTO_MISS_LIMIT = 3;
/** 읽기의 종류: 스스로 도는 확인(열 때 · 돌아올 때 포함) · 사람이 누른 확인 · 기한 때 한 번 읽기. */
type ReadKind = "auto" | "pressed" | "deadline";
// 라틴 핸들(@bot)도 읽는 소리로 조사를 고른다.
const josa = (word: string) => (takesFinalForm(word) ? "final" : "other");

export function useOauthWatch(
  workspaceId: string,
  connection: HostedAgentConnection | null,
  address: Address,
  onRead: (next: HostedAgentConnection) => void,
  /** 목록에서 연 연결: 열자마자 한 번 읽는다(첫 읽기까지 옛 상태를 보이지 않게). */
  readOnOpen = false,
  /** 주소 장에서도 스스로 확인한다(닷츠). */
  onAddress = false
) {
  const checker = useRef<{ id: string; run: () => Promise<HostedAgentConnection> } | null>(null);
  if (connection && checker.current?.id !== connection.id) {
    checker.current = { id: connection.id, run: hostedOauthChecker(workspaceId, connection) };
  }
  const read = useRef(onRead);
  read.current = onRead;
  // 시계는 뒤로 가지 않는다(기기 시계를 되돌려도 지난 기한이 다시 열리지 않게).
  const [nowMs, setNowMs] = useState(() => Date.now());
  const clock = useRef(nowMs);
  clock.current = nowMs;
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  // 스스로 도는 확인이 한 번 돌 때마다 하나씩 늘어 다음 타이머를 건다(상한은 횟수가 아니라 기한).
  const [attempts, setAttempts] = useState(0);
  // 누른 확인만 단추를 바꾼다. 스스로 도는 확인 · 돌아올 때 · 기한 때의 읽기는 단추를 건드리지 않는다.
  const [checking, setChecking] = useState(false);
  // 누른 확인 · 기한 때 읽기의 실패는 바로 「불러오지 못했어요」다. 스스로 도는 확인은 잇달아 실패한 수만 센다.
  const [failed, setFailed] = useState(false);
  const [misses, setMisses] = useState(0);
  // 겹친 확인은 요청 하나를 나눠 쓰므로, 실패는 요청마다 한 번만 센다.
  const missed = useRef<Promise<HostedAgentConnection> | null>(null);
  // 기한 뒤에 시작해 성공한 읽기. 이것이 있어야 X-5를 그린다(그 사이 다른 곳에서 승인했을 수 있다).
  const [readAt, setReadAt] = useState<{ id: string; atMs: number } | null>(null);
  const since = useRef<number | null>(null);
  // 새 연결(「다시 연결하기」 뒤)은 실패를 처음부터 센다.
  const [watchedId, setWatchedId] = useState(connection?.id);
  if (connection?.id !== watchedId) {
    setWatchedId(connection?.id);
    setAttempts(0);
    setFailed(false);
    setMisses(0);
  }
  const shownFailed = failed || misses >= OAUTH_AUTO_MISS_LIMIT;
  const raw = connection ? hostedOauthWizard({ connection, address, nowMs }) : null;
  const step = raw?.step;
  const deadlineMs = raw && "deadline" in raw ? raw.deadline?.expiresAtMs : undefined;
  const holding = step === "expired" && !(readAt?.id === connection?.id && (readAt?.atMs ?? 0) >= (deadlineMs ?? 0));
  // 읽기 답이 오기 전에는 기한 직전의 기다림 장을 그대로 둔다(「기한 지남」을 미리 말하지 않는다).
  // 주소 장이면 주소 장 그대로 둔다(장 · 초점이 기다림을 거쳐 두 번 옮겨 가지 않게).
  // 기한 때 읽기가 실패하면 기다림 걸음으로 내려 「불러오지 못했어요 · 다시 시도」 장이 서게 한다.
  const view = holding && connection
    ? hostedOauthWizard({ connection, address: shownFailed ? undefined : address, nowMs: (deadlineMs ?? nowMs) - 1 })
    : raw;

  const fetchOnce = useCallback(async (kind: ReadKind) => {
    const current = checker.current;
    if (!current) return;
    const pressed = kind === "pressed";
    // 겹친 확인은 요청 하나를 나눠 쓰므로, 그 요청이 시작된 때를 함께 쓴다.
    const atMs = since.current ?? Math.max(Date.now(), clock.current);
    since.current = atMs;
    if (pressed) setChecking(true);
    const request = current.run();
    try {
      const next = await request;
      setFailed(false);
      setMisses(0);
      setReadAt({ id: current.id, atMs });
      read.current(next);
    } catch {
      if (kind !== "auto") setFailed(true);
      else if (missed.current !== request) {
        missed.current = request;
        setMisses((count) => count + 1);
      }
    } finally {
      since.current = null;
      if (pressed) setChecking(false);
    }
  }, []);
  const check = useCallback(() => fetchOnce("pressed"), [fetchOnce]);

  useEffect(() => {
    const onVisibility = () => {
      const shown = document.visibilityState !== "hidden";
      setVisible(shown);
      if (shown) setNowMs((before) => Math.max(before, Date.now()));
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  const ticking = visible && (step === "waiting" || step === "address" || (onAddress && step === "finishing"));
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNowMs((before) => Math.max(before, Date.now())), 1_000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  const delay = step ? hostedOauthPollDelay(step, true, visible, onAddress) : 0;
  useEffect(() => {
    if (delay === 0) return;
    const timer = window.setTimeout(() => {
      setAttempts((count) => count + 1);
      void fetchOnce("auto");
    }, delay);
    return () => window.clearTimeout(timer);
  }, [delay, attempts, fetchOnce]);

  // 다시 보이게 되면 5초를 기다리지 않고 한 번 바로 읽는다(그 뒤로 다시 5초 간격, 상한은 기한).
  const wasVisible = useRef(visible);
  useEffect(() => {
    const back = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (back && step && hostedOauthPollDelay(step, true, true, onAddress) > 0) {
      setAttempts((count) => count + 1);
      void fetchOnce("auto");
    }
  }, [visible, step, attempts, fetchOnce, onAddress]);

  // 목록에서 연 기다리는 연결은 열자마자 한 번 읽는다. 기한이 지난 줄은 아래 기한 때 읽기가 한 번 읽는다.
  const openRead = useRef(readOnOpen);
  useEffect(() => {
    if (!openRead.current || !visible || !step) return;
    openRead.current = false;
    if (hostedOauthPollDelay(step, true, true, onAddress) > 0) {
      setAttempts((count) => count + 1);
      void fetchOnce("auto");
    }
  }, [visible, step, fetchOnce, onAddress]);

  // 기한을 넘기면 서버를 한 번 읽고 그 답으로 장을 정한다(실패하면 다시 시도는 사람이 한다).
  // 기한 전에 시작한 읽기가 기한 뒤에 끝나면(readAt이 바뀌면) 기한 뒤의 읽기를 한 번 더 한다.
  useEffect(() => {
    if (holding && visible) void fetchOnce("deadline");
  }, [holding, visible, deadlineMs, readAt, fetchOnce]);

  return { view, check, checking, failed: shownFailed, holding };
}

export function Line({ icon: Icon, children, testId }: { icon: typeof Info; children: ReactNode; testId?: string }) {
  return (
    <DialogNote kind="scope" icon={<Icon aria-hidden="true" className="size-4" />} data-testid={testId}>
      {children}
    </DialogNote>
  );
}

function Remaining({ view, connection, holding }: {
  view: NonNullable<OauthWatch["view"]>;
  connection: HostedAgentConnection;
  /** 기한을 넘겨 서버를 읽는 동안: 「1초 남았어요」 대신 중립 「확인 중」. */
  holding: boolean;
}) {
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const bar = useRef<HTMLSpanElement>(null);
  const deadline = "deadline" in view ? view.deadline : null;
  const leftMs = deadline && "nowMs" in view ? Math.max(0, deadline.expiresAtMs - view.nowMs) : 0;
  const totalMs = deadline ? Math.max(1, deadline.expiresAtMs - connection.createdAtMs) : 1;
  useLayoutEffect(() => {
    bar.current?.style.setProperty("--oauth-left", `${Math.min(100, (leftMs / totalMs) * 100)}%`);
  }, [leftMs, totalMs]);
  if (!deadline || !("soon" in view)) return null;
  const endsAt = locale.formatTime(deadline.expiresAtMs);
  const soon = view.soon && !holding;
  if (deadline.estimated) {
    return (
      <div className="flex min-w-0 flex-col gap-2" data-testid="oauth-wait-time" data-estimated="">
        <span className="text-body font-semibold" data-numeric="">
          {formatMessage("hostedAgents.oauthWait.endsAround", { endsAt })}
        </span>
        <span className="break-keep text-meta text-ink-muted" data-testid="oauth-wait-estimate">
          {formatMessage("hostedAgents.oauthWait.estimateNote", {
            createdAt: locale.formatTime(connection.createdAtMs),
            minutes: Math.round(totalMs / 60_000),
          })}
        </span>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="oauth-wait-time" data-soon={soon ? "" : undefined} data-holding={holding ? "" : undefined}>
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
        {/* 매초 바뀌는 글자는 낭독하지 않는다. 낭독은 아래 분 단위 줄이 한다. */}
        <span aria-hidden="true" className={cn("text-body font-semibold", soon && "text-warn")} data-numeric="">
          {holding
            ? formatMessage("hostedAgents.oauthWait.checking")
            : formatMessage("hostedAgents.oauthWait.remaining", { minutes: view.minutes, seconds: view.seconds })}
        </span>
        <span className="text-meta text-ink-muted" data-numeric="">{formatMessage("hostedAgents.oauthWait.until", { endsAt })}</span>
      </div>
      <span role="status" className="sr-only" data-testid="oauth-wait-spoken">
        {holding
          ? formatMessage("hostedAgents.oauthWait.checking")
          : formatMessage("hostedAgents.oauthWait.remaining", { minutes: Math.ceil(leftMs / 60_000), seconds: 0 })}
      </span>
      <div role="img" aria-label={formatMessage("hostedAgents.oauthWait.timeLeftLabel")} className="h-1 overflow-hidden rounded-full bg-line">
        <span
          ref={bar}
          data-testid="oauth-wait-bar"
          className={cn(
            "block h-full w-[var(--oauth-left)] rounded-full transition-[width] motion-reduce:transition-none",
            soon ? "bg-warn" : "bg-ink-muted"
          )}
        />
      </div>
      {/* 「곧 끝나요」 줄은 늘 자리를 잡아 둔다: 나타날 때 단추가 밀리지 않게(이동 0px). */}
      <span className={cn("break-keep text-meta text-ink-muted", !soon && "invisible")} aria-hidden={!soon || undefined} data-testid="oauth-wait-soon">
        {formatMessage("hostedAgents.oauthWait.soonNote")}
      </span>
    </div>
  );
}

/** 「연결됨」 장의 다음 한 걸음. 문장 둘 + 단추 하나이고, 좁으면 단추가 문장 아래로 내려간다(시안 E-7a2). */
function ConnectedNext({ title, detail, action, busy = false, onAction, testId }: {
  title: string; detail: string; action: string; busy?: boolean; onAction: () => void; testId: string;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg bg-sheet p-4" data-testid="oauth-connected-next">
      <div className="flex min-w-0 flex-1 basis-pane-sm flex-col gap-1">
        <span className="break-keep text-body font-semibold">{title}</span>
        <span className="break-keep text-meta text-ink-muted">{detail}</span>
      </div>
      <Button type="button" busy={busy} onClick={onAction} data-testid={testId}>
        {action}
        {!busy && <ArrowRight aria-hidden="true" />}
      </Button>
    </div>
  );
}

/** 대화 위의 문(`ExternalAgentDoor`)이 건네는 「연결됨」 뒤의 갈래 — 코어 `externalAgentEntry`의 `next` 그대로다. */
export type OauthDoorNext = Extract<ReturnType<typeof externalAgentEntry>, { kind: "open" }>["next"];

type PageProps = {
  watch: OauthWatch;
  connection: HostedAgentConnection;
  /** 만든 창에서 넣은 이름. 명부에 아직 없을 때 쓴다. */
  names: { displayName: string; handle: string };
  titleRef: RefObject<HTMLHeadingElement>;
  onClose: () => void;
  onRestart: () => void;
  /** 대화 위의 문에서 연 창. 있으면 「연결됨」 장은 개인 연결의 다음 걸음(시안 E-1a3 · E-3a2)이다. */
  next?: OauthDoorNext | null;
  /** 닷츠를 데려오는 창(#8092). 장마다 ChatGPT에서 누를 것 하나를 말한다. */
  dots?: boolean;
};

/** 닷츠는 채널을 고르지 않고 승인해도 1:1에서 바로 불러 볼 수 있다: 「부를 곳이 없어요」에서 멈추지 않는다. */
const DOTS_NEXT: OauthDoorNext = { kind: "openDm", leadKey: "hostedAgents.entry.dmLead" };

function Frame({ titleRef, title, lead, children, footer, leading, onClose }: {
  titleRef: RefObject<HTMLHeadingElement>; title: string; lead: string; children?: ReactNode; footer: ReactNode; leading?: ReactNode; onClose: () => void;
}) {
  return (
    <>
      <DialogHeader showClose onClose={onClose} className="pt-3">
        <DialogTitle ref={titleRef} tabIndex={-1} className="text-display font-bold focus-visible:focus-ring">{title}</DialogTitle>
        <DialogDescription>{lead}</DialogDescription>
      </DialogHeader>
      <DialogBody>{children}</DialogBody>
      <DialogFooter leading={leading}>{footer}</DialogFooter>
    </>
  );
}

/** X-3 · X-4 · X-5와 상태를 못 읽은 장. 머리(제목 · 설명) · 몸 · 아래 단추를 모두 그린다. */
export function OauthWaitPage(props: PageProps) {
  const formatMessage = useFormatMessage();
  const { watch, connection, titleRef, onClose, onRestart, dots = false } = props;
  const view = watch.view;
  const close = (
    <Button type="button" variant="secondary" onClick={onClose} data-testid="oauth-close">
      {formatMessage("common.action.close")}
    </Button>
  );
  // 닷츠의 남은 한 번은 우리 화면에 없다: 브라우저가 띄운 「ChatGPT를 열까요?」를 눌러야 상대가 들어온다. 승인 코드가 끝난 뒤에는 그 누름도 소용없다.
  if (dots && (view?.step === "expired" || (view?.step === "finishing" && view.lapsed))) {
    return (
      <Frame
        titleRef={titleRef}
        title={formatMessage("hostedAgents.dots.timeUp")}
        lead={formatMessage("hostedAgents.dots.timeUpLead")}
        footer={<Button type="button" onClick={onRestart} data-testid="oauth-restart">{formatMessage("hostedAgents.dots.reconnect")}</Button>}
        onClose={onClose}
      />
    );
  }
  if (view?.step === "connected" || view?.step === "expired") return <NamedPage {...props} close={close} />;
  if (dots && view?.step === "finishing") {
    return <Frame titleRef={titleRef} title={formatMessage("hostedAgents.dots.pressOpenTitle")} lead={formatMessage("hostedAgents.dots.pressOpenLead")} footer={close} onClose={onClose} />;
  }
  if (view?.step === "finishing") {
    return <Frame titleRef={titleRef} title={formatMessage("hostedAgents.oauthConnected.finishingTitle")} lead={formatMessage("hostedAgents.oauthConnected.finishingDetail", { minutes: 1 })} footer={close} onClose={onClose} />;
  }
  if (view?.step !== "waiting") return null;
  const retry = (
    <Button type="button" busy={watch.checking} onClick={() => void watch.check()} data-testid="oauth-retry">
      {!watch.checking && <RefreshCw aria-hidden="true" />}
      {formatMessage("common.action.retry")}
    </Button>
  );
  if (watch.failed) {
    return <Frame titleRef={titleRef} title={formatMessage("hostedAgents.oauthWait.loadFailedTitle")} lead={formatMessage("hostedAgents.oauthWait.loadFailedDetail")} footer={<>{close}{retry}</>} onClose={onClose} />;
  }
  return (
    <Frame
      titleRef={titleRef}
      title={formatMessage("hostedAgents.oauthWait.title")}
      lead={formatMessage("hostedAgents.oauthWait.lead")}
      leading={<span className="min-w-0 break-keep text-meta text-ink-muted">{formatMessage("hostedAgents.oauthWait.closeNote")}</span>}
      footer={close}
      onClose={onClose}
    >
      <div className="flex min-w-0 flex-col gap-3 rounded-lg bg-sheet p-4">
        <Remaining view={view} connection={connection} holding={watch.holding} />
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          {/* 단추 글자는 바꾸지 않는다(폭이 흔들리지 않게). 「확인 중」은 늘 자리를 잡은 옆 표시로. */}
          <Button type="button" variant="secondary" size="sm" busy={watch.checking} onClick={() => void watch.check()} data-testid="oauth-check">
            {!watch.checking && <RefreshCw aria-hidden="true" />}
            {formatMessage("hostedAgents.oauthWait.checkNow")}
          </Button>
          <span className={cn("text-meta text-ink-muted", !watch.checking && "invisible")} aria-hidden={!watch.checking || undefined} data-testid="oauth-checking">
            {formatMessage("hostedAgents.oauthWait.checking")}
          </span>
        </div>
      </div>
      <Line icon={Lock}>{formatMessage("hostedAgents.oauthWait.lockedNote")}</Line>
    </Frame>
  );
}

/** X-4 · X-5. 이름 · 채널은 이 두 장에서만 읽는다(기다리는 동안 명부 · 채널 요청 0). */
function NamedPage({ watch, connection, names, titleRef, onClose, onRestart, close, next = null, dots = false }: PageProps & { close: ReactNode }) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const { directory } = useDirectory(workspaceId);
  const channels = useChannels(workspaceId).groups.channels;
  const navigate = useNavigate();
  const member = memberFor(directory, connection.agentMemberId);
  const name = member?.displayName ?? names.displayName;
  const handle = member?.handle ?? names.handle;
  const view = watch.view;
  if (view?.step === "expired") {
    const minutes = view.deadline ? Math.round((view.deadline.expiresAtMs - connection.createdAtMs) / 60_000) : 15;
    return (
      <Frame
        titleRef={titleRef}
        title={formatMessage("hostedAgents.oauthExpired.title")}
        lead={formatMessage("hostedAgents.oauthExpired.detail", { minutes })}
        footer={<>{close}<Button type="button" onClick={onRestart} data-testid="oauth-restart">{formatMessage("hostedAgents.oauthExpired.reconnect")}</Button></>}
        onClose={onClose}
      >
        <div className="flex min-w-0 flex-col gap-2" data-testid="oauth-expired-facts">
          <Line icon={Link2}>{formatMessage("hostedAgents.oauthExpired.addressKept")}</Line>
          <Line icon={AtSign}>{formatMessage("hostedAgents.oauthExpired.handleBound", { handle, handleJosa: josa(handle) })}</Line>
          <Line icon={Info} testId="oauth-no-reissue">{formatMessage("hostedAgents.oauthExpired.noReissue")}</Line>
        </div>
      </Frame>
    );
  }
  // 문 갈래는 서버가 승인한 채널을 주지 않은 연결에만 선다. 채널이 실려 오면 X-4(그 채널에서 불러 보기)가 그대로다.
  const door = next ?? (dots ? DOTS_NEXT : null);
  const title = dots
    ? formatMessage("hostedAgents.invite.enteredTitle", { name, josa: josa(name) })
    : formatMessage("hostedAgents.oauthConnected.title");
  if (door !== null && (connection.approvedChannelIds.length === 0 || connection.classification === "personal")) {
    return <DoorConnectedPage next={door} title={title} hint={!dots} connection={connection} name={name} handle={handle} titleRef={titleRef} onClose={onClose} close={close} />;
  }
  const channelNames = connection.approvedChannelIds.map((id) => {
    const found = channels.find((channel) => uuidEq(channel.id, id));
    return `#${found?.name ?? formatMessage("workspace.directory.unnamedChannel")}`;
  });
  const first = connection.approvedChannelIds[0];
  return (
    <Frame
      titleRef={titleRef}
      title={title}
      lead={first === undefined
        ? formatMessage("hostedAgents.oauthConnected.noChannelDetail")
        : formatMessage("hostedAgents.oauthConnected.detail", { channels: channelNames.join(", "), name, handle, nameJosa: josa(name) })}
      footer={close}
      onClose={onClose}
    >
      {first === undefined ? (
        <InlineBanner variant="band" tone="neutral" message={formatMessage("hostedAgents.oauthConnected.noChannelNote")} testId="oauth-no-channel" />
      ) : (
        <>
          <ConnectedNext
            title={formatMessage("hostedAgents.oauthConnected.tryTitle", { channel: channelNames[0] ?? "" })}
            detail={formatMessage("hostedAgents.oauthConnected.tryDetail", { handle, handleJosa: josa(handle) })}
            action={formatMessage("hostedAgents.oauthConnected.tryAction", { channel: channelNames[0] ?? "" })}
            onAction={() => { onClose(); navigate(channelPath(first)); }}
            testId="oauth-try"
          />
          <Line icon={Info}>{formatMessage("hostedAgents.oauthConnected.disconnectNote")}</Line>
        </>
      )}
    </Frame>
  );
}

/**
 * 대화 위의 문에서 만든 연결의 「연결됨」 장(ADR-0162 증보 14 EN3, 시안 E-1a3 · E-3a2 · E-3b · E-3d).
 * 대화에서 만든 연결은 내 것이라 승인 화면에서 채널을 고르지 않는다. 그래서 「승인한 채널」 문장 대신
 * 「지금 1:1에서 부를 수 있고, 채널은 승인 뒤」를 말한다. 1:1에서 시작했으면 다음 걸음은 그 에이전트와의 1:1이고
 * (승인 없음), 실패하면 이 장에 남아 까닭과 「다시 시도」만 보인다(시안 E-3d). 채널에서 시작한 갈래의 「추가 요청」 단추는
 * 팀원 호출 묶음의 요청 창이 들어온 뒤에 선다 — 갈 곳이 없는 단추를 세우지 않는다.
 */
function DoorConnectedPage({ next, title, hint, connection, name, handle, titleRef, onClose, close }: {
  next: OauthDoorNext;
  title: string;
  /** 채널에 들이는 법(「내 도구」) 한 줄. 팀으로 데려온 것에는 맞지 않아 세우지 않는다. */
  hint: boolean;
  connection: HostedAgentConnection;
  name: string;
  handle: string;
  titleRef: RefObject<HTMLHeadingElement>;
  onClose: () => void;
  close: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  // 같은 틱에 두 번 눌러도 요청은 하나다(busy 단추는 다시 그린 뒤에야 누름을 막는다).
  const inFlight = useRef(false);
  // 실패 띠가 서거나 걷히면 누른 단추가 사라진다. 초점이 창 밖으로 빠지지 않게 제목으로 옮긴다(#7131과 같은 규칙).
  const seen = useRef(failed);
  useEffect(() => {
    if (seen.current === failed) return;
    seen.current = failed;
    titleRef.current?.focus();
  }, [failed, titleRef]);

  async function openDm() {
    if (inFlight.current) return;
    inFlight.current = true;
    setOpening(true);
    setFailed(false);
    try {
      // 서버가 이 짝의 DM을 정한다(멱등). 명부가 아직 새 에이전트를 모르더라도 연결의 멤버 id로 연다.
      const opened = await openDirectMessage(workspaceId, connection.agentMemberId);
      client.setQueryData<Channel[]>(["channels", workspaceId], (current) =>
        current ? upsertChannel(current, opened.channel) : [opened.channel]
      );
      void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
      onClose();
      navigate(channelPath(opened.channel.id));
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setOpening(false);
    }
  }

  const dm = next.kind === "openDm";
  return (
    <Frame
      titleRef={titleRef}
      title={title}
      lead={formatMessage("hostedAgents.entry.connected", { agent: name, handle, agentJosa: josa(name) })}
      leading={hint && dm && !failed ? <span className="min-w-0 grow basis-action break-keep break-words text-meta text-ink-muted" data-testid="oauth-door-hint">{formatMessage("hostedAgents.entry.dmHint")}</span> : undefined}
      footer={close}
      onClose={onClose}
    >
      {dm && failed && (
        <InlineBanner
          variant="band"
          message={formatMessage("hostedAgents.entry.openFailed")}
          actionLabel={formatMessage("common.action.retry")}
          onAction={() => void openDm()}
          testId="oauth-open-dm-failed"
        />
      )}
      {dm && !failed && (
        <ConnectedNext
          title={formatMessage("hostedAgents.entry.dmNext")}
          detail={formatMessage("hostedAgents.entry.dmDetail")}
          action={opening ? formatMessage("hostedAgents.entry.opening") : formatMessage("hostedAgents.entry.dmAction", { agent: name, agentJosa: josa(name) })}
          busy={opening}
          onAction={() => void openDm()}
          testId="oauth-open-dm"
        />
      )}
      {!failed && <Line icon={Info}>{formatMessage("hostedAgents.oauthConnected.disconnectNote")}</Line>}
    </Frame>
  );
}
