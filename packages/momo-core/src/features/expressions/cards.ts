import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import { expressionFailureKey } from "./cardCopy";
import { matchesExpressionContract } from "./contracts";
import { LINK_AWAITING_APPROVAL_CODE, MANUAL_UPLOAD_CODES } from "./types";
import type { ExpressionAddPolicy, ExpressionApproval, ExpressionChoice, ExpressionDraft, ExpressionKind, ExpressionLinkChoice, ManualUploadCode } from "./types";
import type { MembershipRole } from "../../lib/api";

const MANUAL_UPLOAD_KEYS: Record<ManualUploadCode, PlainMessageKey> = {
  source_blocked: "expressions.manual.sourceBlocked",
  source_unavailable: "expressions.manual.sourceUnavailable",
  source_too_large: "expressions.manual.sourceTooLarge",
  source_unsupported: "expressions.manual.sourceUnsupported",
  source_timeout: "expressions.manual.sourceTimeout",
  source_invalid_media: "expressions.manual.sourceInvalidMedia",
  video_processing_unavailable: "expressions.manual.videoProcessingUnavailable",
  video_conversion_failed: "expressions.manual.videoConversionFailed",
};

/**
 * The sentence for a slot that has no picture. A fetch failure, then a generation or
 * assembly failure (ADR-0218 G3.8), then a neutral line: a code this build has never seen
 * must not leave an empty line where the reason belongs. The key comes off the wire, so
 * the own-property check keeps `constructor` and `__proto__` from answering for a code.
 */
function manualUploadKey(code: string): PlainMessageKey {
  return (Object.hasOwn(MANUAL_UPLOAD_KEYS, code) ? MANUAL_UPLOAD_KEYS[code as ManualUploadCode] : null)
    ?? expressionFailureKey(code)
    ?? "expressions.card.manualFallback";
}

/**
 * The host of an agent's link candidate that is waiting for a person (ADR-0218 §18), or null. Only a `url`
 * origin carries the code, and only the host is read: the card shows where the picture will come from, never
 * a path or a query (the server sends `https://host/` alone, and this reads no further even if it did not).
 */
function awaitingLinkHost(draft: ExpressionDraft): string | null {
  if (draft.state !== "manual_upload_required" || draft.code !== LINK_AWAITING_APPROVAL_CODE) return null;
  if (draft.origin.kind !== "url" || typeof draft.origin.sourceUrl !== "string") return null;
  try {
    const url = new URL(draft.origin.sourceUrl);
    return url.protocol === "https:" && url.hostname !== "" ? url.hostname : null;
  } catch { return null; }
}

/**
 * Where an agent's approval card points its 「출처」 line (#5966, 시안 11 X5-나): the site's front page and nothing more.
 * The server already sends an agent candidate's link as `https://host/` (ADR-0218 D5, `card_link_host_only`), and the
 * card keeps that promise on its own side too: whatever comes in, a path, a query, a fragment or user info never
 * reaches the `href`. Anything that is not an https or http address is no link at all. (A link a person pasted into
 * their own import keeps `sourceLink` as it was.)
 */
function hostOnlyLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.hostname === "") return null;
    return `${url.protocol}//${url.host}/`;
  } catch { return null; }
}

/** Approval status is independent: a failed fetch leaves the request pending. */
export function expressionDraftCard(draft: ExpressionDraft, nowMs: number, pending = true) {
  const expired = nowMs >= draft.expiresAtMs;
  const open = pending && !expired;
  const linkHost = awaitingLinkHost(draft);
  return {
    state: !pending ? "settled" as const : expired ? "expired" as const : draft.state,
    sourceLink: draft.origin.sourceUrl,
    /** The same source as its site alone (#5966): what an agent's approval card links to. */
    sourceSiteLink: hostOnlyLink(draft.origin.sourceUrl),
    preview: open && draft.state === "ready" ? draft.media : null,
    canApprove: open && draft.state === "ready",
    canUpload: open && draft.state === "manual_upload_required",
    /** An agent's link nobody has fetched: approving it fetches it once (ADR-0218 §18). The host is all the card shows. */
    linkHost,
    canFetch: open && linkHost !== null,
    uploadLabelKey: "expressions.draft.upload" as const satisfies PlainMessageKey,
    code: draft.code,
    lineKey: !pending ? "expressions.set.settledDone" : expired ? "expressions.set.settledExpired" :
      draft.state === "manual_upload_required" ? manualUploadKey(draft.code) : "expressions.draft.question" satisfies PlainMessageKey,
  };
}

/** Whether the person looking at an `expression.create` card may decide it, and if not, the one line said instead. */
export type ExpressionDecider =
  | { canDecide: true }
  | { canDecide: false; reasonKey: "expressions.approval.adminsDecide" | "expressions.approval.guestsCannotDecide" };

/**
 * Who may decide an `expression.create` card, read the way the server's decision route reads it (ADR-0186 v8 X8-3,
 * `momo_expressions::adder_allows`): a person who is not a guest and is within the team's add policy as it is now
 * (`members`: anyone; `admins`: owners and admins). The card shows a line in place of its buttons for anyone else
 * (#5966, 시안 11 X5-나), so nobody presses a button the server will refuse.
 *
 * This only takes buttons away. A role the roster has not told us yet decides nothing here: the buttons stay and the
 * server, which checks again on every decision, answers. The face rule (only the pictured person) is the card's own
 * per-candidate lock and is not repeated here.
 */
export function expressionDecider(role: MembershipRole | undefined, addPolicy: ExpressionAddPolicy): ExpressionDecider {
  if (role === "guest") return { canDecide: false, reasonKey: "expressions.approval.guestsCannotDecide" };
  if (addPolicy === "admins" && role === "member") return { canDecide: false, reasonKey: "expressions.approval.adminsDecide" };
  return { canDecide: true };
}

/** One 「원본 사진」 line. `attachmentId` is set only when there is a picture to try to show. */
export interface ExpressionSourceLine {
  kind: "attached" | "none";
  attachmentId: string | null;
  labelKey: PlainMessageKey;
  /** What the line says when the attachment cannot be opened: deleted or out of reach (G1). */
  missingLabelKey: PlainMessageKey;
}

export interface ExpressionApprovalSummary {
  /** Pictures on the card that exist: a slot that failed is not a picture. */
  count: number;
  /** 「그림 n장」, or null when there is nothing to count. A number only (ADR-0218 G5, model A). */
  countLabelRef: MessageRef<"expressions.card.pictureCount"> | null;
  /** One line per distinct original, in the order the candidates name them. */
  sources: ExpressionSourceLine[];
}

/**
 * What the head of an approval card says about AI-made pictures (ADR-0218 G1, G5).
 *
 * Both lines belong to `generated` candidates only: a picture fetched from a link or
 * uploaded by hand has no original photo and costs no generation, so a request made of
 * those reads exactly as it did before. Inside a generated candidate the pointer has three
 * answers and the card keeps them apart. A UUID is an attached original. `null` is a
 * request made from words alone, which the card says out loud. Absent means the server
 * (C2) does not say, and an unknown must not turn into a claim, so no line is made.
 */
export function expressionApprovalSummary(drafts: readonly ExpressionDraft[]): ExpressionApprovalSummary {
  const generated = drafts.filter((draft) => draft.origin.kind === "generated");
  const count = generated.filter((draft) => draft.state === "ready").length;
  const seen = new Set<string | null>();
  const sources: ExpressionSourceLine[] = [];
  for (const draft of generated) {
    const attachmentId = readSourcePointer(draft.origin.sourceAttachmentId);
    if (attachmentId === undefined || seen.has(attachmentId)) continue;
    seen.add(attachmentId);
    sources.push({
      kind: attachmentId === null ? "none" : "attached",
      attachmentId,
      labelKey: attachmentId === null ? "expressions.card.sourcePhotoNone" : "expressions.card.sourcePhoto",
      missingLabelKey: "expressions.card.sourcePhotoNone",
    });
  }
  return { count, countLabelRef: count > 0 ? { key: "expressions.card.pictureCount", values: { count: String(count) } } : null, sources };
}

/** A real id, `null` for words alone, or undefined for absent and anything unreadable. */
function readSourcePointer(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * What registering this draft sends. `kind` (ADR-0218 §10 J3) is the one the person chose; leave it out and
 * the server recommends one for the stored large picture. It is not part of the pin: a replacement upload
 * invalidates the choice by revision and hash, never by kind.
 */
export function expressionChoice(draft: ExpressionDraft, nowMs: number, kind?: ExpressionKind): ExpressionChoice | null {
  if (!expressionDraftCard(draft, nowMs).canApprove || draft.state !== "ready") return null;
  return { draftId: draft.draftId, revision: draft.revision, sha256: draft.media.large.sha256, ...(kind ? { kind } : {}) };
}

/** What approving an agent's link candidate sends (ADR-0218 §18): no hash, since there is no picture until the approval fetches it. */
export function expressionLinkChoice(draft: ExpressionDraft, nowMs: number): ExpressionLinkChoice | null {
  return expressionDraftCard(draft, nowMs).canFetch ? { draftId: draft.draftId, revision: draft.revision } : null;
}

/**
 * What the decision's answer means for a link approval (ADR-0218 §18 and appendix C). A 409 naming one of the
 * fetch reasons is the candidate's new code, and the card stays pending; a 503 `expression_link_busy` took
 * nothing and the person presses again later. Anything else is not about the link, so it is `null` and the
 * card reads the receipt the way it always has.
 */
export function expressionLinkDecision(httpStatus: number, receiptStatus: unknown): { kind: "failed"; code: ManualUploadCode } | { kind: "busy" } | null {
  if (httpStatus === 503 && receiptStatus === "expression_link_busy") return { kind: "busy" };
  if (httpStatus === 409 && typeof receiptStatus === "string" && (MANUAL_UPLOAD_CODES as readonly string[]).includes(receiptStatus)) {
    return { kind: "failed", code: receiptStatus as ManualUploadCode };
  }
  return null;
}

/** A code this build has not seen, in the shape the server writes codes (lower snake case). */
const FUTURE_CODE = /^[a-z][a-z0-9_]{0,63}$/u;

/**
 * Reads the server-authored candidates of an `expression.create` card. The whole card is held to the contract,
 * with one allowance: a candidate without a picture may carry a code this build does not know yet. That
 * candidate is judged as if its code were a known one and keeps its own code, so the card stands and that one
 * line falls back to the neutral sentence (`manualUploadKey`) instead of every candidate going missing
 * (#5934: the link code did exactly that to cards from a newer server). Returns the value it was given, the
 * same reference, so a caller that reads it on every render does not see a new card each time.
 */
export function readExpressionApproval(value: unknown): ExpressionApproval | null {
  if (matchesExpressionContract("Approval", value)) return value as ExpressionApproval;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const candidates = (value as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates)) return null;
  const known = candidates.map((candidate: unknown) => {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return candidate;
    const { state, code } = candidate as { state?: unknown; code?: unknown };
    return state === "manual_upload_required" && typeof code === "string" && FUTURE_CODE.test(code)
      ? { ...candidate, code: "source_unavailable" } : candidate;
  });
  return matchesExpressionContract("Approval", { ...value, candidates: known }) ? value as ExpressionApproval : null;
}

/** A replacement upload invalidates every previously viewed choice. */
export function matchesExpressionChoice(draft: ExpressionDraft, choice: ExpressionChoice, nowMs: number): boolean {
  const current = expressionChoice(draft, nowMs);
  return current !== null && current.draftId === choice.draftId && current.revision === choice.revision && current.sha256 === choice.sha256;
}
