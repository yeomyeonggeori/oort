import { useEffect, useRef, useState } from "react";
import { reportScene } from "@momo/core/features/moderation/report";
import { uuidEq, type Message } from "@momo/core/lib/api";
import { Ban } from "lucide-react";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import type { DialogFocusTarget } from "@/design/ui/dialog";
import { Popover, PopoverAnchor, PopoverContent } from "@/design/ui/popover";
import { foldedStandInSelector, messageIdSelector } from "@/features/inbox/anchor";
import { memberFor, useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { canBlockMember } from "@momo/core/features/moderation/blocks";
import { BlockedLine, BlockStage } from "./BlockParts";
import { useHidden } from "./hiddenContext";
import { ReportFields, ReportResult } from "./ReportForm";
import { usePressGuard } from "./usePressGuard";
import { useReport, useSendingFlag } from "./useReport";

// Reading this as: a small anchored sheet under one message (report) for internal team users on web+Tauri, density 6/10, motion 2/10.

// =============================================================================
// 글 신고: 누른 글 바로 아래의 한 장 (ADR-0241 D11, 시안 「신고와 차단」 물음 1의 B).
//
// 줄이 아니라 셸이 든다: 보내면 그 줄은 가린 글로 바뀌거나 옆의 가린 글에 겹쳐 들어가 사라지는데, 결과는 같은 자리에서 말해야 한다. 그래서 줄의
// DOM이 아니라 글의 번호로 자리를 찾고, 겹쳐 들어갔으면 대신 서 있는 줄을 쓴다.
// =============================================================================

export interface ReportRequest {
  message: Message;
  /** 누른 줄이 있던 목록. 같은 글이 대화와 스레드에 함께 서 있을 수 있다. */
  list: HTMLElement | null;
  /** 닫으면 초점이 갈 자리. */
  opener: DialogFocusTarget;
  /** 글의 메뉴에서 「차단하기」를 눌렀다. 신고를 건너뛰고 묻는 데서 시작한다. */
  step?: "block";
}

export function ReportCard({ request, onClose }: { request: ReportRequest | null; onClose: () => void }) {
  // 닫히는 움직임 동안에도 같은 글에 붙어 있게 마지막 것을 든다.
  const last = useRef(request);
  if (request !== null) last.current = request;
  const sending = useRef(false);
  const shown = last.current;
  return (
    <Popover open={request !== null} modal onOpenChange={(open) => !open && !sending.current && onClose()}>
      {shown !== null && <Card key={`${shown.message.id}:${shown.step ?? ""}`} request={shown} sending={sending} onClose={onClose} />}
    </Popover>
  );
}

function Card({ request, sending, onClose }: { request: ReportRequest; sending: { current: boolean }; onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const box = useRef<DOMRect>(rectOf(0, 0, 0, 0));
  const anchor = useRef({
    getBoundingClientRect: () => (box.current = placeUnder(findBubble(request), panel.current?.offsetHeight ?? 0) ?? box.current),
  });
  return (
    <>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        ref={panel}
        opener={request.opener}
        side="bottom"
        align="start"
        sideOffset={GAP}
        // 새 글이 오거나 줄이 가린 글로 바뀌면 글의 자리가 옮겨진다. 짧게 떠 있는 한 장이라 그림마다 다시 잰다.
        updatePositionStrategy="always"
        className="report-card rounded-lg p-0"
        aria-label={useFormatMessage()(request.step === "block" ? "moderation.block.action" : "moderation.report.action")}
        data-testid="report-card"
      >
        <CardSteps request={request} sending={sending} onClose={onClose} />
      </PopoverContent>
    </>
  );
}

/** 신고 → 「○○ 님 차단하기」 → 차단할까요 → 차단했어요. 글의 메뉴에서 바로 차단하면 묻는 데서 시작한다. */
function CardSteps({ request: { message, step: first }, sending, onClose }: { request: ReportRequest; sending: { current: boolean }; onClose: () => void }) {
  const { workspaceId, session } = useSession();
  const { canBlock, blocks } = useHidden();
  const { directory } = useDirectory(workspaceId);
  const author = memberFor(directory, message.authorMemberId);
  const [step, setStep] = useState<"report" | "block" | "blocked">(first ?? "report");
  const guard = usePressGuard(step);
  if (author !== null && step !== "report") {
    return (
      <div onClickCapture={guard}>
        {step === "block" ? (
          <BlockStage member={author} sending={sending} onCancel={onClose} onDone={() => setStep("blocked")} />
        ) : (
          <div className="report-body" data-done="">
            <BlockedLine member={author} sending={sending} onUndone={onClose} />
          </div>
        )}
      </div>
    );
  }
  const blockable = canBlock && canBlockMember(author, session.member.id) && !blocks.some((one) => uuidEq(one.memberId, author?.id));
  return <CardBody message={message} sending={sending} blockName={blockable ? author?.displayName : undefined} onBlock={() => setStep("block")} />;
}

function CardBody({ message, sending, blockName, onBlock }: { message: Message; sending: { current: boolean }; blockName: string | undefined; onBlock: () => void }) {
  const { workspaceId } = useSession();
  const t = useFormatMessage();
  const { hide } = useHidden();
  const { directory } = useDirectory(workspaceId);
  const channels = useChannels(workspaceId).data;
  const [target] = useState({ kind: "message" as const, id: message.id });
  // 볼 사람이 없었어도 내 화면에서는 가린다(D2).
  const report = useReport(target, () => hide(message.id));
  useSendingFlag(sending, report.sending);
  const { outcome } = report;
  const guard = usePressGuard(outcome);
  const result = useRef<HTMLDivElement>(null);
  // 누른 단추가 결과로 바뀌면 초점이 갈 곳이 없다. 결과가 받는다.
  useEffect(() => {
    if (outcome !== null) result.current?.focus({ preventScroll: true });
  }, [outcome]);

  return (
    <div onClickCapture={guard} className="report-body" data-done={outcome === null ? undefined : ""}>
      {outcome !== null ? (
        <>
          <div ref={result} tabIndex={-1} className="rounded-md focus-visible:focus-ring">
            <ReportResult outcome={outcome} target="message" />
          </div>
          {blockName !== undefined && (
            <Button type="button" size="sm" variant="secondary" className="report-wide text-danger" onClick={onBlock} data-testid="report-then-block">
              <Ban aria-hidden="true" />
              <span className="truncate">{t("moderation.block.actionNamed", { name: blockName })}</span>
            </Button>
          )}
        </>
      ) : (
        <>
          <ReportFields
            report={report}
            scene={reportScene("message", memberFor(directory, message.authorMemberId), channels?.find((channel) => uuidEq(channel.id, message.channelId)))}
          />
          <Button
            type="button"
            size="sm"
            className="report-wide"
            busy={report.sending}
            aria-disabled={!report.ready || undefined}
            onClick={report.send}
            data-testid="report-send"
          >
            {t(report.sending ? "moderation.report.sending" : "moderation.report.action")}
          </Button>
        </>
      )}
    </div>
  );
}

const GAP = 6;
/** 창의 끝과 띄우는 틈(`PopoverContent`의 `collisionPadding`)에 위 틈을 더한 값. */
const EDGE = GAP + 8;

/** 그 글의 말풍선. 줄 꼴이면 글의 몸, 겹쳐 들어갔으면 대신 서 있는 줄이다. */
function findBubble({ message, list }: ReportRequest): DOMRect | null {
  const root = list?.isConnected ? list : document;
  const row = root.querySelector<HTMLElement>(messageIdSelector(message.id)) ?? root.querySelector<HTMLElement>(foldedStandInSelector(message.id));
  const hidden = row?.querySelector("[data-testid='hidden-message']");
  const body = hidden ?? row?.querySelector("[data-bubble-anchor]") ?? row?.querySelector("[data-row-body]") ?? row;
  const box = body?.getBoundingClientRect() ?? null;
  // 겹친 가린 글은 뒤의 장들이 말풍선 아래로 나와 있다: 그 줄의 끝까지가 글이다.
  const line = hidden?.parentElement?.getBoundingClientRect();
  return box === null || line === undefined ? box : rectOf(box.left, box.top, box.width, line.bottom - box.top);
}

/**
 * 한 장이 설 닻. 글 아래에 자리가 없으면 위로 뒤집히는데(Radix), 긴 글이면 위에도 없다. 그때는 닻의 아래 끝을 올려서 그 글 위에 겹쳐 세운다:
 * 창 밖에 서서 보이지 않는 것보다 낫다.
 */
function placeUnder(bubble: DOMRect | null, height: number): DOMRect | null {
  if (bubble === null) return null;
  const room = height + EDGE;
  const fits = bubble.bottom + room <= window.innerHeight || bubble.top - room >= 0;
  const bottom = fits ? bubble.bottom : Math.max(bubble.top, window.innerHeight - room);
  return rectOf(bubble.left, bubble.top, bubble.width, bottom - bubble.top);
}

function rectOf(left: number, top: number, width: number, height: number): DOMRect {
  const rect = { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height };
  return { ...rect, toJSON: () => rect };
}
