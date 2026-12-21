import { Link } from "react-router-dom";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogGroup,
  DialogHeader,
  DialogNote,
} from "@/design/ui/dialog";
import { Button } from "@/design/ui/button";
import {
  INSPECTOR_CLOSE,
  INSPECTOR_DIGESTS_HEADING,
  INSPECTOR_ITEMS_HEADING,
  INSPECTOR_NOTE,
  INSPECTOR_NOTHING_READABLE,
  INSPECTOR_OPEN_ITEM,
  INSPECTOR_TITLE,
  RECEIPT_ONLY_READABLE,
  WITHHELD_EXPLAIN_COPY,
  digestSourceLabel,
  inspectorBudgetLabel,
  inspectorItemMeta,
  inspectorModelLabel,
  inspectorUnlistedLabel,
  receiptSummaryLabel,
  withheldLabel,
  type ReceiptChipModel,
} from "@momo/core/features/memory/presentation";
import {
  memoryKindLabel,
  memoryOriginLabel,
} from "@momo/core/features/memory/browser";
import { EvidenceLinks } from "./EvidenceLinks";

// =============================================================================
// 서빙 인스펙터: 「이 답에 쓰인 기억」 (ADR-0196 D7 영수증 · D12 V6, #3174).
//
// 서버가 이 답을 만들 때 쓴 영수증을 그대로 그린다: 실린 요약과 항목, 기억 칸 예산, 보류 개수.
// 지금 다시 찾은 결과가 아니다. 그래서 여기서는 아무것도 걸러 내거나 채워 넣지 않는다.
//   - 읽을 수 없는 기억은 목록에 없고 개수만 「열어 볼 수 없는 기억」으로 말한다.
//   - 보류 개수는 API가 주었을 때만(요청자에게만) 그리고 0이면 그리지 않는다. 내용은 없다.
// =============================================================================

const DAY = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric" });

export function MemoryReceiptInspector({
  open,
  onOpenChange,
  model,
  channelId,
  opener,
  onJump,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  model: ReceiptChipModel;
  channelId: string;
  opener: HTMLElement | null;
  onJump?: (messageId: string, seq: number) => void;
}) {
  const nothingListed = model.digests.length === 0 && model.items.length === 0;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent opener={opener} data-testid="memory-inspector">
        <DialogHeader
          title={INSPECTOR_TITLE}
          description={
            <span data-testid="memory-inspector-summary">
              <span data-numeric="">
                {receiptSummaryLabel(model.servedCount)}
              </span>
            </span>
          }
        >
          <p
            className="break-keep text-meta text-ink-muted"
            data-testid="memory-inspector-budget"
          >
            <span data-numeric="">
              {inspectorBudgetLabel(model.usedChars, model.budgetChars)}
            </span>
          </p>
        </DialogHeader>

        <DialogBody>
          {model.digests.length > 0 && (
            <DialogGroup
              title={INSPECTOR_DIGESTS_HEADING}
              aria-label={INSPECTOR_DIGESTS_HEADING}
              data-testid="memory-inspector-digests"
              divided={false}
            >
              <ul className="flex flex-col divide-y divide-line">
                {model.digests.map((digest) => (
                  <li key={digest.id} className="p-3" data-testid="memory-inspector-digest">
                    <p className="whitespace-pre-line break-keep text-body text-ink">
                      {digest.body}
                    </p>
                    <p className="mt-1 text-meta text-ink-muted">
                      {digestSourceLabel(digest)}
                      {digest.model !== undefined
                        ? ` · ${inspectorModelLabel(digest.model)}`
                        : ""}
                    </p>
                    <EvidenceLinks
                      evidence={digest.evidence}
                      currentChannelId={channelId}
                      onJump={(messageId, seq) => {
                        onOpenChange(false);
                        onJump?.(messageId, seq);
                      }}
                      testId="memory-inspector-evidence"
                    />
                  </li>
                ))}
              </ul>
            </DialogGroup>
          )}

          {model.items.length > 0 && (
            <DialogGroup
              title={INSPECTOR_ITEMS_HEADING}
              aria-label={INSPECTOR_ITEMS_HEADING}
              data-testid="memory-inspector-items"
              divided={false}
            >
              <ul className="flex flex-col divide-y divide-line">
                {model.items.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-col gap-1 p-3"
                    data-testid="memory-inspector-item"
                  >
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-surface-muted px-2 py-1 text-meta text-ink-muted">
                        {memoryKindLabel(item.kind)}
                      </span>
                      <span className="text-meta text-ink-muted">
                        {memoryOriginLabel(item.origin)}
                      </span>
                    </span>
                    <p className="whitespace-pre-line break-keep text-body text-ink">
                      {item.body}
                    </p>
                    <p className="text-meta text-ink-muted" data-numeric="">
                      {inspectorItemMeta(
                        DAY.format(item.validFromMs),
                        item.sourceCount
                      )}
                    </p>
                    <div>
                      <Button asChild variant="secondary" size="sm" className="tap-target">
                        <Link
                          to={`/memory?item=${encodeURIComponent(item.id)}`}
                          onClick={() => onOpenChange(false)}
                          data-testid="memory-inspector-item-link"
                        >
                          {INSPECTOR_OPEN_ITEM}
                        </Link>
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </DialogGroup>
          )}

          {nothingListed && (
            <p
              className="break-keep text-body text-ink-muted"
              data-testid="memory-inspector-nothing"
            >
              {INSPECTOR_NOTHING_READABLE}
            </p>
          )}
          {model.unlistedCount > 0 && (
            <DialogNote kind="unknown" data-testid="memory-inspector-unlisted">
              <span data-numeric="">
                {inspectorUnlistedLabel(model.unlistedCount)}
              </span>
            </DialogNote>
          )}
          <DialogNote kind="scope">
            <span>{RECEIPT_ONLY_READABLE}</span>
            <span className="text-meta text-ink-muted">{INSPECTOR_NOTE}</span>
          </DialogNote>

          {model.withheldCount !== null && (
            <DialogGroup divided={false} data-testid="memory-inspector-withheld">
              <DialogNote kind="unknown">
                <span className="text-body text-ink" data-numeric="">
                  {withheldLabel(model.withheldCount)}
                </span>
                <span className="text-meta text-ink-muted">
                  {WITHHELD_EXPLAIN_COPY}
                </span>
              </DialogNote>
            </DialogGroup>
          )}
        </DialogBody>

        <DialogFooter
          cancelLabel={INSPECTOR_CLOSE}
          cancelTestId="memory-inspector-close"
          onCancel={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
