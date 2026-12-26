import { useEffect, useRef, useState } from "react";
import { teamAiDelegationsOf } from "@momo/core/features/timeline/teamAiDelegation";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { useOffline } from "@/features/common/useOffline";
import { resumeAttempt, runMakeAttempt, type MakeAttempt } from "@/features/expressions/makeFlow";
import { useRemakeSource } from "@/features/expressions/useRemakeSource";
import type { AppIconAnswerProps } from "@/features/timeline/AppIconAnswer";
import { Avatar } from "@/features/timeline/MessageRow";
import { memberFor } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { APP_ICON_LOOK, wornPicture } from "./appIconLook";
import { AppIconChoices, AppIconStage, useAppIconPictures } from "./AppIconStage";
import { readAppIcons, undoAppIconChange, useAppIcons, wearAppIcon, wearPictureAsAppIcon, type AppIconChange } from "./appIconStore";

// =============================================================================
// 대화에서 고르는 카드 (#8158, ADR-0240 D5, 확정 시안 `icon-make-2`). 그림 넷 · 「다시 부탁하기」 · 「이 아이콘으로 바꾸기」.
//
// 부탁한 사람의 맥 앱에서만 선다(판정은 코어 `myAppIconPicturesOf`). 바꾼 뒤의 모습은 저장하지 않는다: 이 맥이 지금 입은 아이콘이 이 카드의
// 그림이면 「바꿨어요」다. 그래서 설정에서 다른 것을 고르면 카드도 다시 고르는 모습이다.
// =============================================================================

const BOX = "app-icon-card ai-card rounded-2xl card-edge bg-surface p-4 shadow-sm";

export default function AppIconMakeCard({ message, pictures, directory }: AppIconAnswerProps) {
  const t = useFormatMessage();
  const offline = useOffline();
  const { workspaceId, session } = useSession();
  const icons = useAppIcons();
  const previews = useAppIconPictures(message.channelId, pictures);
  const [picked, setPicked] = useState(0);
  /** 이 카드에서 되돌렸다: 벗은 그림과 그때 돌아간 아이콘(되돌리는 동안은 아직 모른다). 그 뒤에 다른 것을 고르면 지난 일이다. */
  const [undone, setUndone] = useState<{ from: string; to?: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  /** 「다시 부탁하기」: 보내는 중이거나 보냈다. */
  const [again, setAgain] = useState<"sending" | "sent" | null>(null);
  const [trouble, setTrouble] = useState<PlainMessageKey | null>(null);
  const attempt = useRef<MakeAttempt | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const runId = typeof message.props?.run_id === "string" ? message.props.run_id : "";
  const source = useRemakeSource({ workspaceId, channelId: message.channelId, runId, memberId: session.member.id });
  // 코메토가 맡겼으면 그린 이는 따로 있다. 카드는 에이전트가 쓴 글에만 선다.
  const drawer = teamAiDelegationsOf(message.props, "agent").find(({ kind }) => kind === "app_icon");
  const drawnBy = memberFor(directory, drawer?.agentMemberId);

  const { worn } = icons;
  const back = undone !== null && undone.from !== worn && (undone.to === undefined || undone.to === worn) ? undone : null;
  const place = pictures.findIndex(({ id }) => id === worn);
  const state = back !== null ? "undone" : worn !== null && place >= 0 ? "worn" : "choose";
  const preview = previews[picked]!;

  // 여기서 누른 단추는 다음 모습에 없다. 초점을 그 자리에 온 단추로 옮긴다. 한 번 누름에 한 번이다: 이 맥의 아이콘은 하나라 다른 카드에서
  // 바꿔도 이 카드의 모습이 바뀐다.
  const pressed = useRef(false);
  useEffect(() => {
    if (!pressed.current) return;
    pressed.current = false;
    const next = card.current?.querySelector<HTMLElement>("[data-app-icon-next]:not(:disabled)") ?? card.current?.querySelector<HTMLElement>("input:checked");
    next?.focus();
  }, [state, again]);

  async function change(ask: () => Promise<AppIconChange>, then: (result: AppIconChange) => void = () => {}) {
    setBusy(true);
    setTrouble(null);
    pressed.current = true;
    const result = await ask();
    then(result);
    if (result !== "done") pressed.current = false;
    if (result === "refused") setTrouble("settings.appIcon.failed");
    setBusy(false);
  }

  /** 같은 글을 새 부탁으로 보낸다. 답은 이 대화에 새 카드로 온다. */
  async function askAgain(button: HTMLElement) {
    if (source === null) return;
    setAgain("sending");
    setTrouble(null);
    attempt.current = resumeAttempt(attempt.current, { agentId: source.agentId, file: null, body: source.body, appIcon: true });
    try {
      await runMakeAttempt(workspaceId, attempt.current, { step: () => {}, uploading: () => {}, cancelled: () => false });
      // 그새 다른 곳으로 갔으면 초점을 데려오지 않는다.
      pressed.current = document.activeElement === button;
      setAgain("sent");
    } catch {
      setAgain(null);
      setTrouble("settings.appIcon.askFailed");
    }
  }

  const wear = () => {
    if (preview.status === "ready") void change(() => wearPictureAsAppIcon(pictures[picked]!.id, preview.dataUrl));
  };
  const undo = () => {
    const from = worn!;
    // 셸의 답이 오면 입은 것부터 바뀐다. 그 사이에 고르는 모습이 잠깐 끼지 않도록 되돌리는 중임을 먼저 적는다.
    setUndone({ from });
    void change(undoAppIconChange, (result) => setUndone(result === "done" ? { from, to: readAppIcons().worn } : null));
  };

  const reuse = () => void change(() => wearAppIcon(undone!.from), (result) => {
    if (result === "done") setUndone(null);
  });

  const failed = trouble === null ? null : <p role="alert" className="mt-2 break-keep text-meta text-danger">{t(trouble)}</p>;
  if (state !== "choose") {
    const own = previews[place];
    const face = back === null && own?.status === "ready" ? own.dataUrl : wornPicture(icons);
    return (
      <div ref={card} className={BOX} data-testid="app-icon-make-card" data-state={state}>
        <div className="flex items-center gap-3">
          {face === null ? <span className="app-icon-worn app-icon-slot" /> : <img src={face} alt="" draggable={false} className="app-icon-worn" />}
          <div className="min-w-0 flex-1" role="status">
            <p className="break-keep text-body font-semibold text-ink">
              {back === null ? t("settings.appIcon.changed") : t("settings.appIcon.undone", { icon: worn !== null && APP_ICON_LOOK[worn] ? worn : "other" })}
            </p>
            <p className="text-meta text-ink-muted">{t("settings.appIcon.thisMac")}</p>
          </div>
          {back === null
            ? <Button type="button" variant="secondary" busy={busy} data-app-icon-next="" onClick={undo}>{t("settings.appIcon.undo")}</Button>
            : <Button type="button" variant="secondary" busy={busy} data-app-icon-next="" onClick={reuse}>{t("settings.appIcon.useAgain")}</Button>}
        </div>
        {failed}
      </div>
    );
  }
  return (
    <div ref={card} className={BOX} data-testid="app-icon-make-card" data-state={state}>
      <AppIconStage dock={preview.status === "ready" ? preview.dataUrl : wornPicture(icons)}>
        <AppIconChoices name={`app-icon-card-${message.id}`} previews={previews} picked={picked} disabled={busy} onPick={setPicked} />
      </AppIconStage>
      <ButtonRow className="mt-3 justify-end">
        {drawnBy !== null && (
          <span className="me-auto flex min-w-0 items-center gap-1 text-meta text-ink-muted" data-testid="app-icon-drawn-by">
            <Avatar member={drawnBy} className="size-4" faceSize={16} />
            <span className="truncate">{t("settings.appIcon.drawnBy", { name: drawnBy.displayName, josa: takesFinalForm(drawnBy.displayName) ? "final" : "other" })}</span>
          </span>
        )}
        {source !== null && again !== "sent" && (
          <Button type="button" variant="secondary" busy={again === "sending"} disabled={offline || busy} onClick={(event) => void askAgain(event.currentTarget)}>
            {t("settings.appIcon.askAgain")}
          </Button>
        )}
        {/* 늘 서 있어야 글이 들어설 때 읽힌다. `contents`라 비어 있을 때는 자리도 간격도 없다. */}
        <span role="status" className="contents">
          {again === "sent" && <span className="text-meta text-ink-muted">{t("settings.appIcon.asked")}</span>}
        </span>
        {preview.status === "failed"
          ? <Button type="button" data-app-icon-next="" onClick={() => previews.forEach((one) => one.status === "failed" && one.retry())}>{t("app.load.retry")}</Button>
          : <Button type="button" data-app-icon-next="" busy={busy} disabled={preview.status !== "ready" || again === "sending"} onClick={wear}>{t("settings.appIcon.wear")}</Button>}
      </ButtonRow>
      {failed}
    </div>
  );
}
