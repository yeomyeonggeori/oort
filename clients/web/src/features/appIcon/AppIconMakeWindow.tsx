import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Laptop, Loader2 } from "lucide-react";
import { useNavigate } from "react-router-dom";
import {
  APP_ICON_WORDS, appIconMakersFrom, appIconMakerToAsk, appIconWords, canAskForAppIcon, type AppIconMaker,
} from "@momo/core/features/appIcon/model";
import { isComposingEvent, isWithinJustComposedWindow } from "@momo/core/features/chat/composerKeys";
import { upsertChannel } from "@momo/core/features/directory/model";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import type { Channel, MessageAttachment } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, type DialogFocusTarget } from "@/design/ui/dialog";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useOffline } from "@/features/common/useOffline";
import { resumeAttempt, runMakeAttempt, type MakeAttempt } from "@/features/expressions/makeFlow";
import { useChosenAskAgent } from "@/features/quickAsk/askAgentStore";
import { cohostedStatusQuery } from "@/features/settings/cohostedReads";
import { Avatar } from "@/features/timeline/MessageRow";
import { channelsQueryKey, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { appIconMakersKey, stopAppIconAsk, useAppIconResult, type SentAppIconAsk } from "./appIconAsk";
import { wornPicture } from "./appIconLook";
import { AppIconMakerMenu } from "./AppIconMakerMenu";
import { AppIconChoices, AppIconSlots, AppIconStage, useAppIconPictures } from "./AppIconStage";
import { useAppIcons, wearPictureAsAppIcon } from "./appIconStore";

// =============================================================================
// 앱 아이콘 만들기 (#8158, ADR-0240, 확정 시안 `icon-make-2`). 쓰기 → 그리는 중 → 고르기 → 쓰기.
//
// 부탁은 이모티콘과 같은 길로 나간다(`makeFlow`): 그 에이전트와의 1:1 대화에 쓴 글 그대로 한 통. 답도 그 대화에 남으므로 창을 닫아도
// 잃는 것이 없다. 그리는 중에 닫은 창은 다시 열면 그 자리다. 고르다가 닫은 창은 쓰던 글을 든 처음 화면이다: 그림은 대화의 카드에 있고,
// 여기서는 그 글을 고치거나 지워 새로 부탁할 수 있다.
// =============================================================================

export interface AppIconMakeWindowProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** `GET …/agents/makers?for=app_icon`의 답 그대로. */
  makers: unknown;
  opener: DialogFocusTarget | null;
}

/** 「같은 서버의 Hermes」를 잇는 카드가 서는 화면(AI 개요의 맨 위). */
const CONNECT_HERMES_PATH = "/ai";

export function AppIconMakeWindow({ open, onOpenChange, makers: answer, opener }: AppIconMakeWindowProps) {
  const t = useFormatMessage();
  const client = useQueryClient();
  const navigate = useNavigate();
  const { workspaceId, session } = useSession();
  const offline = useOffline();
  const { data: members } = useDirectory(workspaceId);
  const makers = useMemo(() => appIconMakersFrom(answer, members ?? []), [answer, members]);
  const [chosen, choose] = useChosenAskAgent(workspaceId, session.member.id, ":app-icon");
  const maker = appIconMakerToAsk(makers, chosen);
  const now = wornPicture(useAppIcons());
  // 아이콘을 그리는 것은 같은 서버의 Hermes뿐이다(ADR-0240 D2). 바깥 에이전트를 이어도 여기서는 부탁할 수 없으므로 「에이전트 연결」은 그
  // Hermes를 아직 잇지 않았고 이을 수 있는 사람(서버 운영자, 서버의 답)에게만 선다.
  const { data: hermes } = useGuardedCachedQuery({ ...cohostedStatusQuery(workspaceId), enabled: open, keepPrevious: true });
  const connect = hermes?.kind === "ready" && hermes.status.connectedAgentId === null
    ? () => {
        onOpenChange(false);
        navigate(CONNECT_HERMES_PATH);
      }
    : null;

  const [words, setWords] = useState("");
  /** 그린 것을 보고 고칠 점. */
  const [note, setNote] = useState("");
  /** 보내는 중인 글. */
  const [sending, setSending] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  /** 보낸 부탁과 그때 고른 에이전트. */
  const [asked, setAsked] = useState<{ ask: SentAppIconAsk; maker: AppIconMaker } | null>(null);
  const [trouble, setTrouble] = useState<PlainMessageKey | null>(null);
  const attempt = useRef<MakeAttempt | null>(null);
  const wantsStop = useRef(false);
  const composedAt = useRef<number | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const result = useAppIconResult(asked?.ask ?? null, open && sending === null);
  const stage = sending !== null ? "making"
    : asked === null ? "write"
    : result.kind === "ready" ? "pick"
    : result.kind === "said" || result.kind === "ended" ? "failed" : "making";

  // 부탁이 끝나면 서버가 아는 것(누가 그려 줬나)도 바뀐다. 다음에 메뉴를 열 때 옛말을 하지 않게 다시 읽는다.
  const ended = asked === null || result.kind === "asked" || result.kind === "drawing" ? null : `${asked.ask.messageId} ${result.kind}`;
  useEffect(() => {
    if (ended !== null) void client.invalidateQueries({ queryKey: appIconMakersKey(workspaceId) });
  }, [client, workspaceId, ended]);

  /** 처음 화면으로. `left`는 칸에 남길 글이다. */
  function reset(left = "") {
    attempt.current = null;
    setWords(left);
    setNote("");
    setAsked(null);
    setTrouble(null);
  }

  function close() {
    if (stage !== "making") reset(stage === "pick" ? words : "");
    onOpenChange(false);
  }

  // 누른 단추가 다음 화면에 없으면 초점이 갈 곳을 잃는다. 화면이 바뀔 때마다 그 화면의 첫 할 일로 옮긴다.
  const stood = useRef(stage);
  useEffect(() => {
    if (!open || stood.current === stage) return;
    stood.current = stage;
    (textarea.current && stage !== "pick" ? textarea.current : panel.current?.querySelector<HTMLElement>("[data-app-icon-next], input:checked"))?.focus();
  }, [open, stage]);

  async function stop(ask: SentAppIconAsk | null) {
    wantsStop.current = true;
    setStopping(true);
    setTrouble(null);
    // 아직 보내는 중이면 보내기가 끝난 자리(`send`)가 이어서 멈춘다.
    if (ask === null) return;
    try {
      if (await stopAppIconAsk(workspaceId, ask) === "stopped") setAsked(null);
      else await client.invalidateQueries({ queryKey: ["app-icon-ask", workspaceId, ask.messageId] });
    } catch {
      setTrouble("timeline.requestCard.stopFailed");
    } finally {
      wantsStop.current = false;
      setStopping(false);
    }
  }

  async function send(body: string) {
    if (maker === null || sending !== null) return;
    setTrouble(null);
    setSending(body);
    const current = resumeAttempt(attempt.current, { agentId: maker.agent.id, file: null, body, appIcon: true });
    attempt.current = current;
    try {
      const sent = await runMakeAttempt(workspaceId, current, { step: () => {}, uploading: () => {}, cancelled: () => wantsStop.current });
      attempt.current = null;
      setWords(body);
      setNote("");
      if (sent === "cancelled") {
        wantsStop.current = false;
        setStopping(false);
        setAsked(null);
      } else {
        const { channel, message } = sent;
        client.setQueryData<Channel[]>(channelsQueryKey(workspaceId), (list) => (list ? upsertChannel(list, channel) : [channel]));
        const ask = { messageId: message.id, seq: message.seq, channelId: channel.id, agentId: maker.agent.id };
        setAsked({ ask, maker });
        if (wantsStop.current) void stop(ask);
      }
    } catch {
      wantsStop.current = false;
      setStopping(false);
      setTrouble("settings.appIcon.askFailed");
    } finally {
      setSending(null);
    }
  }

  const choosing = <AppIconMakerMenu makers={makers} maker={maker} onChoose={choose} onConnect={connect} />;
  const blocked = maker === null || offline;
  /** 글을 쓰는 칸. 고르는 화면에서는 고칠 점을 쓴다. */
  const box = (value: string, set: (next: string) => void, placeholder: PlainMessageKey, max: number) => (
    <div className="app-icon-box">
      <textarea
        ref={textarea}
        value={value}
        rows={2}
        maxLength={max}
        aria-label={t(placeholder)}
        placeholder={t(placeholder)}
        onChange={(event) => set(event.target.value)}
        onCompositionEnd={() => {
          composedAt.current = Date.now();
        }}
        className="app-icon-words text-body text-ink placeholder:text-ink-muted"
        data-testid="app-icon-words"
      />
      <div className="flex">{choosing}</div>
    </div>
  );
  const troubleLine = trouble !== null ? <p role="alert" className="break-keep text-meta text-danger">{t(trouble)}</p>
    : offline && stage !== "making" ? <p role="status" className="break-keep text-meta text-ink-muted"><BlockedReason frame="sendRequestLater" /></p>
    : null;

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent
        ref={panel}
        opener={opener}
        className="max-w-pane-calendar"
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          stood.current = stage;
          if (stage !== "write" && stage !== "failed") return;
          event.preventDefault();
          textarea.current?.focus();
        }}
        onEscapeKeyDown={(event) => {
          // 한글을 짓는 중의 Esc는 글자를 거둘 뿐이다. 맥 앱(WebKit)은 조합이 끝난 뒤 평범한 Esc를 보낸다.
          if (isComposingEvent(event) || isWithinJustComposedWindow(composedAt.current, Date.now())) event.preventDefault();
        }}
        data-stage={stage}
        data-testid="app-icon-make"
      >
        <DialogHeader title={t("settings.appIcon.makeTitle")} />
        {stage === "pick" && result.kind === "ready" && asked !== null ? (
          <PickIcon
            key={asked.ask.messageId}
            channelId={asked.ask.channelId}
            pictures={result.pictures}
            now={now}
            box={box(note, setNote, "settings.appIcon.note", Math.max(0, APP_ICON_WORDS.max - words.length - 1))}
            trouble={troubleLine}
            blocked={blocked}
            onAgain={() => void send(appIconWords(words, note))}
            onTrouble={setTrouble}
            onWorn={() => {
              reset();
              onOpenChange(false);
            }}
          />
        ) : (
          <>
            <DialogBody>
              <AppIconStage dock={now}>
                {stage === "making" ? <AppIconSlots />
                  : stage === "failed" ? (
                    <Say title={t("settings.appIcon.noPicture")}>
                      <p className="line-clamp-3 break-keep text-label text-ink-muted">{result.kind === "said" ? result.words : t("settings.appIcon.noAnswer")}</p>
                    </Say>
                  ) : members !== undefined && maker === null ? (
                    <Say title={t("settings.appIcon.noMaker")}>
                      {connect !== null && <Button type="button" size="sm" variant="secondary" onClick={connect}>{t("hostedAgents.wizard.title")}</Button>}
                    </Say>
                  ) : now === null ? null : <img src={now} alt={t("settings.appIcon.current")} draggable={false} className="app-icon-big" />}
              </AppIconStage>
              {stage === "making" ? (
                <div className="app-icon-box" data-asked="">
                  <p className="app-icon-words whitespace-pre-wrap text-body text-ink-muted" data-testid="app-icon-asked">{sending ?? words}</p>
                  <div className="flex items-center justify-between gap-2">
                    <Asked maker={asked?.maker ?? maker} />
                    <span role="status" className="flex shrink-0 items-center gap-1 pe-2 text-meta text-ink-muted" data-testid="app-icon-progress">
                      <Loader2 className="spinner-busy size-4" aria-hidden="true" />
                      {t(sending === null && result.kind === "drawing" ? "settings.appIcon.drawing" : "settings.appIcon.asked")}
                    </span>
                  </div>
                </div>
              ) : box(words, setWords, "settings.appIcon.words", APP_ICON_WORDS.max)}
              {troubleLine}
            </DialogBody>
            {stage === "making" ? (
              <DialogFooter>
                <Button type="button" variant="secondary" busy={stopping} data-app-icon-next="" onClick={() => void stop(sending === null ? asked?.ask ?? null : null)} data-testid="app-icon-stop">
                  {t("settings.appIcon.stop")}
                </Button>
              </DialogFooter>
            ) : (
              <DialogFooter
                cancelLabel={t("common.action.cancel")}
                onCancel={close}
                primaryLabel={t(stage === "failed" ? "settings.appIcon.askAgain" : "settings.appIcon.ask")}
                primaryDisabled={blocked || !canAskForAppIcon(words)}
                onPrimary={() => void send(appIconWords(words))}
                primaryTestId="app-icon-ask"
              />
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Say({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-1 text-center" role="status">
      <p className="break-keep text-body font-semibold text-ink">{title}</p>
      {children}
    </div>
  );
}

/** 누구에게 갔나. 맡길 상대를 아는 코메토는 「코메토 → Hermes」다. */
function Asked({ maker }: { maker: AppIconMaker | null }) {
  if (maker === null) return null;
  return (
    <span className="flex min-w-0 items-center gap-2 text-label font-semibold text-ink">
      {[maker.agent, ...(maker.via === null ? [] : [maker.via])].map((agent, index) => (
        <span key={agent.id} className="flex min-w-0 items-center gap-2">
          {index > 0 && <ArrowRight className="size-4 shrink-0 text-icon" aria-hidden="true" />}
          <Avatar member={agent} className="size-6" faceSize={24} />
          <span className="truncate">{agent.displayName}</span>
        </span>
      ))}
    </span>
  );
}

/** 고르기. 그림은 여기서 받는다: 고른 그림이 와야 입을 수 있고, 못 받았으면 그 자리에서 다시 받는다. */
function PickIcon({ channelId, pictures, now, box, trouble, blocked, onAgain, onTrouble, onWorn }: {
  channelId: string;
  pictures: readonly MessageAttachment[];
  now: string | null;
  box: React.ReactNode;
  trouble: React.ReactNode;
  blocked: boolean;
  onAgain: () => void;
  onTrouble: (key: PlainMessageKey | null) => void;
  onWorn: () => void;
}) {
  const t = useFormatMessage();
  const previews = useAppIconPictures(channelId, pictures);
  const [picked, setPicked] = useState(0);
  const [busy, setBusy] = useState(false);
  const preview = previews[picked]!;

  async function use() {
    if (preview.status !== "ready") return;
    onTrouble(null);
    setBusy(true);
    const change = await wearPictureAsAppIcon(pictures[picked]!.id, preview.dataUrl);
    setBusy(false);
    if (change === "refused") onTrouble("settings.appIcon.failed");
    else onWorn();
  }

  return (
    <>
      <DialogBody>
        <AppIconStage dock={preview.status === "ready" ? preview.dataUrl : now}>
          <AppIconChoices name="app-icon-choice" previews={previews} picked={picked} disabled={busy} onPick={setPicked} />
        </AppIconStage>
        {box}
        {trouble}
      </DialogBody>
      <DialogFooter
        leading={
          <span className="flex items-center gap-1 text-meta text-ink-muted">
            <Laptop className="size-3" aria-hidden="true" />
            {t("settings.appIcon.thisMac")}
          </span>
        }
      >
        <Button type="button" variant="secondary" disabled={blocked || busy} onClick={onAgain} data-testid="app-icon-again">{t("settings.appIcon.askAgain")}</Button>
        {preview.status === "failed"
          ? <Button type="button" onClick={() => previews.forEach((one) => one.status === "failed" && one.retry())}>{t("app.load.retry")}</Button>
          : <Button type="button" busy={busy} disabled={preview.status !== "ready"} onClick={() => void use()} data-testid="app-icon-use">{t("settings.appIcon.use")}</Button>}
      </DialogFooter>
    </>
  );
}
