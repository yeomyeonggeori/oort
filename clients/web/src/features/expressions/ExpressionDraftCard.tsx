import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { EXPRESSION_FILE_ACCEPT, validExpressionFile } from "./media";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import { expressionChoice, expressionDraftCard, expressionLinkChoice } from "@momo/core/features/expressions/cards";
import type { MessageKey } from "@momo/core/i18n";
import { LEGACY_EXPRESSION_KIND, recommendedKindForDraft } from "@momo/core/features/expressions/kind";
import { EXPRESSION_KINDS, type ExpressionChoice, type ExpressionDraft, type ExpressionKind, type ExpressionLinkChoice } from "@momo/core/features/expressions/types";
import { Button } from "@/design/ui/button";
import { SegmentedControl } from "@/design/ui/segmented-control";
import { GithubExternalLink } from "@/features/github/GithubExternalLink";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useExpressions } from "./context";
import { ExpressionImage } from "./ExpressionImage";

// 종류 고르기의 문장은 모두 사전에서 온다(`expressions.kind.*`). 종류 이름은 코어의 목록(`EXPRESSION_KINDS`)에서 오고
// 이 파일에 낱말로 두지 않는다(직접 문구 장부).
const KIND_LABEL = { emoji: "expressions.kind.emoji", sticker: "expressions.kind.sticker" } as const satisfies Record<ExpressionKind, MessageKey>;
const KIND_HINT = { emoji: "expressions.kind.hintEmoji", sticker: "expressions.kind.hintSticker" } as const satisfies Record<ExpressionKind, MessageKey>;

/**
 * What a link approval came back with when it did not register (ADR-0218 §18, #5934). `link_failed`: the fetch
 * failed and the card has already put the reason on this candidate. `link_busy`: the server took nothing and
 * the person presses again later.
 */
export type ExpressionDecisionNote = "link_failed" | "link_busy";

export function ExpressionDraftCard({ draft, onReplace, onApprove, busy = false, pending = true, promptLabel, decidable = true, failureSpokenAbove = false, siteOnlySource = false, compact }: {
  draft: ExpressionDraft;
  /**
   * 승인 카드의 짧은 짜임(#8136): 그림 · 이름 · 할 일만 앞에 서고, 에이전트가 쓴 설명과 종류는 「자세히」에 접힌다.
   * `actions`는 등록 옆의 다른 할 일, `more`는 접힌 칸에 함께 넣을 것. 등록할 그림이 있을 때만 쓰인다.
   */
  compact?: { actions?: ReactNode; more?: ReactNode };
  /**
   * 「출처」 링크가 사이트 첫 화면만 가리킨다(#5966, 시안 11 X5-나). 에이전트가 낸 후보의 카드가 켠다: 서버가 이미 호스트만 싣지만
   * 화면도 스스로 경로 · 쿼리를 `href`에 싣지 않는다. 사람이 자기 가져오기에 붙인 주소는 끈 채로 그대로다.
   */
  siteOnlySource?: boolean;
  /**
   * 보는 사람이 이 요청을 결정할 수 있는가(#5966, 시안 11 X5-나). 아니면 등록 · 가져오기 · 직접 올리기 단추가 서지 않는다 —
   * 서버가 거절할 단추를 세우지 않는다. 까닭 한 줄은 카드(`ExpressionApprovalCard`)가 한 번 말한다.
   */
  decidable?: boolean;
  /**
   * 등록이 실패하면 그 까닭을 위(카드)가 이미 한 줄로 말한다(#5966). 켜면 이 줄은 자기 경고를 세우지 않는다: 한 실패에 경고가
   * 둘 서지 않게. 끄면(혼자 쓰는 자리 — 직접 올리기 · 사진으로 만들기) 전처럼 이 줄이 말한다.
   */
  failureSpokenAbove?: boolean;
  /**
   * 출처 문장 앞의 말. 없으면 「에이전트가 쓴 설명」이다(ADR-0218 D5: 에이전트가 쓴 글은 그렇다고 표시한다).
   * 서버가 직접 쓴 고정 문장(사진 길, H9.7)만 자기 말을 넘겨 받는다: 문장 내용으로 가르지 않는다,
   * 에이전트가 같은 문장을 쓸 수 있기 때문이다.
   */
  promptLabel?: string;
  onReplace: (draft: ExpressionDraft) => void;
  onApprove: (choice: ExpressionChoice | ExpressionLinkChoice) => Promise<ExpressionDecisionNote | void>;
  busy?: boolean;
  pending?: boolean;
}) {
  const { store, offline } = useExpressions();
  const formatMessage = useFormatMessage();
  const [now, setNow] = useState(Date.now());
  const [viewed, setViewed] = useState<string | null>(null);
  // ADR-0218 §10 J3: 종류는 등록하는 순간 정한다. 사람이 고르기 전에는 서버가 같은 규칙으로 정할 추천을
  // 미리 골라 보이고, 보낸 값이 곧 저장되는 값이다. 고른 값은 **그 그림의 핀**에 묶여서(그림이 바뀌면 핀이 바뀐다)
  // 새 그림에는 옛 선택이 따라가지 않고 추천이 다시 정해진다.
  const [chosen, setChosen] = useState<{ pin: string; kind: ExpressionKind } | null>(null);
  const [rights, setRights] = useState(false);
  const [working, setWorking] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState<PlainMessageKey | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const uploadRef = useRef<HTMLButtonElement>(null);
  const lineId = useId();
  const linkNoteId = useId();
  // ADR-0218 §18: an agent's link has no picture to look at; the person approves it by its host.
  const [linkBusy, setLinkBusy] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [focusUpload, setFocusUpload] = useState(false);
  const card = expressionDraftCard(draft, now, pending);
  const linkChoice = expressionLinkChoice(draft, now);
  const sourceHref = siteOnlySource ? card.sourceSiteLink : card.sourceLink;
  const base = expressionChoice(draft, now);
  const pin = base ? `${base.draftId}:${base.revision}:${base.sha256}` : null;
  const explicit = chosen !== null && chosen.pin === pin ? chosen.kind : null;
  const kind = explicit ?? recommendedKindForDraft(draft) ?? LEGACY_EXPRESSION_KIND;
  const choice = base ? { ...base, kind } : null;
  useEffect(() => {
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(2147483647, draft.expiresAtMs - Date.now())));
    return () => window.clearTimeout(timer);
  }, [draft.expiresAtMs]);
  const blocked = busy || working || fetching || offline;
  // The approve control goes away when the fetch fails; the next thing to do is the upload, so focus goes there.
  useEffect(() => {
    if (!focusUpload || card.canFetch) return;
    uploadRef.current?.focus();
    setFocusUpload(false);
  }, [focusUpload, card.canFetch]);
  async function upload(file: File) {
    if (!store || blocked || lock.current) return;
    if (!validExpressionFile(file)) { setError("expressions.import.fileIssue"); return; }
    lock.current = true; setWorking(true); setError(null); setViewed(null); setRights(false);
    try { onReplace(await store.draft({ method: "PUT", path: `${store.base}/expression-drafts/${draft.draftId}/file`, file })); }
    catch { setError("expressions.draft.replaceFailed"); }
    finally { lock.current = false; setWorking(false); }
  }
  async function approve() {
    if (!choice || !pin || viewed !== pin || !rights || blocked || lock.current) return;
    lock.current = true; setWorking(true); setError(null);
    try { await onApprove(choice); }
    catch { if (!failureSpokenAbove) setError("expressions.draft.approveFailed"); }
    finally { lock.current = false; setWorking(false); }
  }
  async function fetchLink() {
    if (!linkChoice || !rights || blocked || lock.current) return;
    lock.current = true; setFetching(true); setError(null); setLinkBusy(false);
    try {
      const note = await onApprove(linkChoice);
      if (note === "link_busy") setLinkBusy(true);
      if (note === "link_failed") setFocusUpload(true);
    }
    catch { if (!failureSpokenAbove) setError("expressions.draft.approveFailed"); }
    finally { lock.current = false; setFetching(false); }
  }
  const kindPicker = <>
    <div className="flex items-center gap-2">
      <span aria-hidden="true" className="text-meta">{formatMessage("expressions.kind.legend")}</span>
      <SegmentedControl legend={formatMessage("expressions.kind.legend")} className="min-w-0 flex-1" testId="expression-draft-kind" disabled={blocked} value={kind} onValueChange={(next) => { if (pin) setChosen({ pin, kind: next }); }}
        options={EXPRESSION_KINDS.map((value) => ({ value, label: formatMessage(KIND_LABEL[value]) }))} />
    </div>
    <p className="text-meta text-ink-muted" data-testid="expression-draft-kind-hint">{formatMessage(KIND_HINT[kind])}</p>
    {explicit === null && <p className="text-meta text-ink-muted" data-testid="expression-draft-kind-auto">{formatMessage("expressions.kind.autoNote")}</p>}
  </>;
  const picture = card.preview && <ExpressionImage key={`${draft.draftId}:${draft.revision}`} item={draft} size="large" onReady={() => setViewed(pin)} />;
  const agentText = draft.origin.prompt && <p className="break-words text-meta text-ink-muted" data-testid="expression-draft-prompt">{promptLabel === undefined ? formatMessage("expressions.set.agentText", { prompt: draft.origin.prompt }) : `${promptLabel} ${draft.origin.prompt}`}</p>;
  const rightsCheck = (key: PlainMessageKey) => <label className="flex items-start gap-2 text-meta active:bg-surface-pressed"><input type="checkbox" checked={rights} onChange={(event) => setRights(event.target.checked)} className="mt-1 accent-ink focus-visible:focus-ring" />{formatMessage(key)}</label>;
  const failures = <>
    {offline && <p role="status" className="text-meta text-ink-muted">{formatMessage("expressions.import.offline")}</p>}
    {error && <p role="alert" className="text-meta text-danger">{formatMessage(error)}</p>}
  </>;
  if (compact && card.canApprove) return <section className="flex flex-col gap-2 border-t border-line py-3 first:border-t-0 first:pt-0 last:pb-0" aria-label={draft.displayName} data-testid="expression-draft" data-state={card.state}>
    <div>{picture}</div>
    <p className="text-body font-semibold">{draft.displayName}</p>
    {/* 얼굴이 있는 그림은 누가 승인하는지까지 말하는 긴 문장을 그대로 쓴다(ADR-0218 D6). */}
    {decidable && rightsCheck(draft.subjectMemberId === null ? "expressions.ask.rights" : "expressions.draft.rights")}
    {(decidable || compact.actions) && <div className="flex flex-wrap items-center gap-2">
      {decidable && <Button type="button" size="sm" disabled={blocked || !rights || !pin || viewed !== pin} onClick={() => void approve()}>{formatMessage(working ? "expressions.draft.approving" : "expressions.ask.register")}</Button>}
      {compact.actions}
    </div>}
    {/* 등록하려는데 그림이 아직 안 섰을 때만 그 까닭을 말한다. */}
    {decidable && rights && viewed !== pin && <p role="status" className="text-meta text-ink-muted">{formatMessage("expressions.draft.waiting")}</p>}
    {failures}
    <details data-testid="expression-draft-more">
      <summary className="-mx-1 w-fit cursor-pointer rounded-sm px-1 py-1 text-meta text-ink-muted hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring">{formatMessage("expressions.card.more")}</summary>
      <div className="flex flex-col gap-2 pt-2">
        <p className="text-meta text-ink-muted"><span className="font-mono">:{draft.name}:</span> {draft.tags.join(" · ")}</p>
        {agentText}
        {decidable && kindPicker}
        {compact.more}
      </div>
    </details>
  </section>;
  return <section className="flex flex-col gap-2 border-t border-line py-3" aria-label={draft.displayName} data-testid="expression-draft" data-state={card.state} data-link-state={card.canFetch ? (fetching ? "fetching" : linkBusy ? "busy" : "awaiting") : undefined}>
    <p className="text-body font-semibold">{draft.displayName} <span className="font-mono text-meta text-ink-muted">:{draft.name}:</span></p>
    <p className="text-meta text-ink-muted">{draft.tags.join(" · ")}</p>
    <p className="text-body" role="status" id={lineId}>{card.canFetch && card.linkHost !== null ? formatMessage("expressions.draft.linkFrom", { host: card.linkHost }) : formatMessage(card.lineKey)}</p>
    {sourceHref && !card.canFetch && <GithubExternalLink href={sourceHref} className="text-signal-text underline focus-visible:focus-ring">{formatMessage("expressions.draft.source", { host: new URL(sourceHref).hostname })}</GithubExternalLink>}
    {agentText}
    {picture}
    {card.canApprove && decidable && <>
      {kindPicker}
      {rightsCheck("expressions.draft.rights")}
      <Button type="button" disabled={blocked || !rights || !pin || viewed !== pin} onClick={() => void approve()} className="self-end">{formatMessage(working ? "expressions.draft.approving" : "expressions.draft.approve")}</Button>
      {viewed !== pin && <p className="text-meta text-ink-muted">{formatMessage("expressions.draft.waiting")}</p>}
    </>}
    {card.canFetch && decidable && <>
      {rightsCheck("expressions.draft.rights")}
      {/* While its own fetch runs the button stays focusable (aria-disabled) so focus and the spoken state stay put; the lock stops a second press. */}
      <Button type="button" className="self-end" data-testid="expression-draft-link-approve" aria-describedby={`${lineId} ${linkNoteId}`}
        aria-disabled={fetching || undefined} disabled={!fetching && (blocked || !rights)} onClick={() => void fetchLink()}>
        {fetching && <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
        {formatMessage(fetching ? "expressions.draft.linkFetching" : "expressions.draft.linkApprove")}
      </Button>
      <p id={linkNoteId} className="text-meta text-ink-muted" aria-live="polite" data-testid="expression-draft-link-note">{formatMessage(linkBusy ? "expressions.draft.linkBusy" : "expressions.draft.linkHint")}</p>
    </>}
    {card.canUpload && decidable && <>
      <input ref={fileRef} type="file" accept={EXPRESSION_FILE_ACCEPT} className="sr-only" tabIndex={-1} aria-label={formatMessage("expressions.draft.replaceInput")} onChange={(event) => { const file = event.target.files?.item(0); event.target.value = ""; if (file) void upload(file); }} />
      <Button ref={uploadRef} type="button" variant="secondary" className="self-start" disabled={blocked} onClick={() => fileRef.current?.click()}>{formatMessage(working ? "expressions.draft.replacing" : card.uploadLabelKey)}</Button>
    </>}
    {failures}
  </section>;
}
