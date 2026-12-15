import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { SecretInput } from "@/features/settings/SecretInput";
import { cn } from "@/design/lib/cn";
import { InlineBanner, Skeleton } from "@/features/common/States";
import {
  deleteProviderChain,
  fetchProviderChain,
  putProviderChain,
  type ProviderChain,
  type ProviderChainProbe,
} from "@momo/core/features/settings/api";
import {
  addDraftRow,
  bearerHint,
  cascadeProbeSummary,
  CHAIN_UNREADABLE,
  chainDirtyHint,
  chainErrorCopy,
  chainSaveMessage,
  chainSummary,
  chainUnreadableCopy,
  draftBlockedHint,
  draftErrors,
  draftFromChain,
  draftIsDirty,
  draftToInput,
  headClaim,
  headEntry,
  hopOrdinal,
  MAX_FALLBACK_HOPS,
  parseProviderChain,
  patchDraftRow,
  probeRows,
  removeDraftRow,
  type ChainDraftRow,
  type DraftRowError,
} from "@momo/core/features/settings/chainModel";
import { choiceLabel, errorMessage, isOperatorDenied, PROVIDER_MODES } from "@momo/core/features/settings/model";
import {
  ConfirmButton,
  Field,
  SaveButton,
  SelectField,
  StatusChip,
  Subsection,
} from "./SettingsFields";
import { useFormatMessage } from "../../i18n/useFormatMessage";

// =============================================================================
// 연결 순서 (ADR-0135 D1 / MOMO-627): the provider cascade, edited as an ordered
// list of fallback hops.
//
// It lives inside 설정 > AI 연결 rather than in a section of its own, because it
// governs the same one thing the panel above governs: which provider an agent
// talks to. The head of the list IS the 연결 above; this block only adds what
// happens when that one stops answering.
//
// Four properties of the surface, each from a server rule rather than taste:
//
//   * The head row is read-only here. `PUT /v1/provider/link/chain` rejects
//     position 0 with a 400, on purpose: two editors for one hop would let this
//     block overwrite the MOMO-583 gated singleton. The row names where it IS
//     edited instead of offering a control that answers 400.
//   * Saving replaces every fallback hop at once, and an omitted key means
//     "keep the one stored at this position". So the key field of a stored hop
//     starts empty and says so; it is not a blank that will wipe anything.
//   * That same replace-all rule makes a chain with an entry this client cannot
//     read UNSAVABLE. A hop that never reached the draft is a hop the next save
//     deletes from the server, ciphertext and all, so the panel refuses to
//     write and says which entry it could not read (`chainUnreadableCopy`).
//   * A server without the endpoint answers 404, and that is the live case
//     until the engine ticket lands. It is stated as "this server has no chain
//     yet", never drawn as a chain with zero hops.
// =============================================================================

const CHAIN_KEY = ["settings", "provider-chain"];

/**
 * 추가가 잠긴 이유를 말하는 한 문장의 id (#1541).
 *
 * 블록에 하나뿐인 인스턴스라 `useId` 가 아니라 상수다 — 형제 화면
 * (`HostedConnectionSection` 의 `OFFLINE_NOTE_ID`)이 같은 이유로 같은 모양이다.
 */
const CHAIN_FULL_NOTE_ID = "chain-full-note";

/**
 * 나머지 두 사유의 id (#1559 — #1541 이 「PR 에 남긴다」고 적어 둔 배선).
 *
 * 추가가 잠기는 사실은 셋(꽉 참·날고 있는 쓰기·읽을 수 없는 사슬)인데 문장을
 * 가리키는 것은 「꽉 참」 하나뿐이었다. 나머지 둘의 문장은 화면에 **있었지만**
 * id 를 갖는 노드가 아니어서 가리킬 수 없었고, 그래서 그 두 프레임의 회색은
 * 아무 말도 하지 않았다 — `aria-disabled` 로 tab order 에 남게 된 뒤로 그 침묵은
 * 더 크게 들린다: 초점은 닿는데 왜 못 하는지는 어디에도 없다.
 */
const CHAIN_UNREADABLE_NOTE_ID = "chain-partial-note";
const CHAIN_BUSY_NOTE_ID = "chain-busy-note";

/**
 * Every read and write goes through the parser, so nothing downstream ever
 * holds an object the server did not actually shape. An unreadable 200 becomes
 * a plain Error and lands on the same inline banner a network failure does.
 */
async function readChain(call: () => Promise<unknown>): Promise<ProviderChain> {
  const chain = parseProviderChain(await call());
  if (chain === null) throw new Error(CHAIN_UNREADABLE);
  return chain;
}

/** Read-only projection of position 0: the singleton, or the env fallback. */
function HeadRow({ chain }: { chain: ProviderChain }) {
  const formatMessage = useFormatMessage();
  const head = headEntry(chain);
  if (head === null) return null;
  return (
    <div
      className="flex flex-col gap-1 border-b border-line bg-surface-raised p-3 last:border-b-0"
      data-testid="chain-head"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-meta text-ink-muted" data-numeric>
          {hopOrdinal(0)}
        </span>
        <span className="min-w-0 break-all text-body font-medium text-ink">
          {head.endpointLabel}
        </span>
        {/* "키" is the wrong noun for position 0 since ADR-0147: the head may
            hold an OAuth grant, and this row sits 200px under a card that just
            said so. One panel gets one vocabulary. */}
        <StatusChip tone={head.bearerConfigured ? "ok" : "warn"}>
          {formatMessage(
            head.bearerConfigured
              ? "settings.aiLink.credentialPresent"
              : "settings.aiLink.credentialAbsent"
          )}
        </StatusChip>
        {!head.enabled && (
          <StatusChip tone="muted">{formatMessage("settings.aiLink.chainDisabled")}</StatusChip>
        )}
        <StatusChip tone="muted">{choiceLabel(PROVIDER_MODES, head.mode)}</StatusChip>
      </div>
      {/* Never an unconditional "가장 먼저 시도합니다.": the server's
          `attemptable` is `enabled && isUsable`, so a head with a 키 없음 chip
          is one the cascade skips. See chainModel.headClaim. */}
      <p className="text-meta text-ink-muted">{headClaim(head)}</p>
    </div>
  );
}

/** One editable fallback hop. */
function HopRow({
  row,
  index,
  error,
  busy,
  locked,
  onPatch,
  onBlurField,
  onRemove,
}: {
  row: ChainDraftRow;
  index: number;
  /** Already filtered by the block: absent until this row has had its turn. */
  error: DraftRowError | undefined;
  /** A write is in flight. Announced, and the reason `locked` is usually true. */
  busy: boolean;
  /**
   * The controls are read-only, for one of two reasons.
   *
   * While a write is IN FLIGHT, because the answer to it REPLACES this draft
   * (`save.onSuccess`): a key typed during the round trip would be thrown away
   * with nothing on screen having said so, which is the one kind of loss this
   * panel cannot undo (R-1 §5, tokens.md §5b: 검증 중에는 폼을 잠근다).
   *
   * And while the chain carries an entry this client could not read, because
   * every edit here would then be one that can never be saved.
   *
   * Locking is safe in a way it is not for ChoiceRadios: the control that
   * starts a save is the save BUTTON, which keeps `aria-disabled` and stays
   * focusable, so no focused element is disabled out from under a keyboard user.
   */
  locked: boolean;
  onPatch: (
    patch: Partial<Pick<ChainDraftRow, "baseUrl" | "bearer" | "mode" | "enabled">>
  ) => void;
  onBlurField: (field: DraftRowError["field"]) => void;
  onRemove: () => void;
}) {
  // Attempt order, not `position`: after a middle hop is deleted the two stop
  // agreeing, and the number a person acts on is the order things are tried in.
  const formatMessage = useFormatMessage();
  const ordinal = hopOrdinal(index + 1);
  const urlId = `chain-url-${row.key}`;
  const bearerId = `chain-bearer-${row.key}`;
  const modeId = `chain-mode-${row.key}`;
  const enabledId = `chain-enabled-${row.key}`;

  return (
    // A real grouping element, so a screen reader hears "3차 provider" once and
    // then four controls inside it, instead of four unrelated controls whose
    // only tie is a repeated prefix in each aria-label. `aria-label` rather than
    // a `legend`, because the group's header line carries the 사용 checkbox and
    // the 삭제 button: a legend cannot hold them without pushing every hop onto
    // an extra row, and aria-label names the fieldset just as well.
    <fieldset
      className="flex min-w-0 flex-col gap-2 border-b border-line p-3 last:border-b-0"
      aria-label={formatMessage("settings.aiLink.hopGroupLabel", { ordinal })}
      aria-busy={busy || undefined}
      data-testid="chain-hop"
      data-hop-enabled={row.enabled ? "true" : "false"}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-meta text-ink-muted" data-numeric>
          {ordinal}
        </span>
        {!row.enabled && (
          <StatusChip tone="muted">{formatMessage("settings.aiLink.chainDisabled")}</StatusChip>
        )}
        {row.isNew && (
          <StatusChip tone="warn">{formatMessage("settings.aiLink.chainUnsaved")}</StatusChip>
        )}
        <span className="flex-1" />
        {/* Native checkbox: this bundle carries no Radix Switch, and the
            platform control already ships the label association, the keyboard
            path and the checked state a screen reader announces.

            The accessible name carries the row, the visible one stays "사용":
            eight fallback hops make eight identical "사용" stops otherwise, and
            a screen reader user tabbing the list cannot tell which provider
            they are about to park. Same rule as the three inputs below, and the
            visible word is kept inside the name so speech input still matches. */}
        <label
          htmlFor={enabledId}
          className="flex shrink-0 cursor-pointer items-center gap-2 rounded-sm px-1 text-meta text-ink press hover:bg-surface-hover"
        >
          <input
            type="checkbox"
            id={enabledId}
            checked={row.enabled}
            disabled={locked}
            aria-label={formatMessage("settings.aiLink.hopEnabledLabel", { ordinal })}
            onChange={(event) => onPatch({ enabled: event.target.checked })}
            className="accent-accent focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50"
          />
          {formatMessage("settings.aiLink.hopEnabled")}
        </label>
        {/* Not gated on `offline`: taking a row out of the DRAFT writes
            nothing, and the save below is what the rail being down actually
            blocks. Disabling it offline would make the panel refuse an edit it
            was perfectly able to make. */}
        <ConfirmButton
          label={formatMessage("settings.aiLink.hopRemoveAction")}
          ariaLabel={formatMessage("settings.aiLink.hopRemoveAriaLabel", { ordinal })}
          question={formatMessage("settings.aiLink.hopRemoveQuestion", { ordinal })}
          confirmLabel={formatMessage("settings.aiLink.hopRemoveConfirm")}
          disabled={locked}
          onConfirm={onRemove}
          testId={`chain-remove-${row.key}`}
        />
      </div>

      {/* Address and key share a line, and wrap to two on a narrow window.
          Still label-above-control, so the Korean label and the long URL never
          fight over one column width; what is dropped is the stacked THIRD of
          the block's height, eight times over. A cascade is read as a list, and
          eight hops that need three screens stop being one.

          The error goes to the control it is about. `draftRowError` names the
          field for that reason: "새 provider는 키를 입력해야 저장돼요."
          rendered under 주소 sends a person to fix the one field they filled
          in correctly. */}
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        {/* The format example is shown where it is still information: on a row
            being filled in, and on a row whose address the panel just
            rejected. On five stored rows it was five repetitions of a rule
            each row's own value already demonstrates. */}
        <div className="min-w-pane-sm flex-1">
          <Field
            label={formatMessage("settings.aiLink.hopBaseUrlLabel")}
            htmlFor={urlId}
            hint={
              row.isNew || error?.field === "baseUrl"
                ? formatMessage("settings.aiLink.hopBaseUrlHint")
                : undefined
            }
            error={error?.field === "baseUrl" ? error.message : null}
          >
            <Input
              id={urlId}
              value={row.baseUrl}
              autoComplete="off"
              disabled={locked}
              aria-label={formatMessage("settings.aiLink.hopBaseUrlAriaLabel", { ordinal })}
              onChange={(event) => onPatch({ baseUrl: event.target.value })}
              onBlur={() => onBlurField("baseUrl")}
            />
          </Field>
        </div>

        <div className="min-w-pane-sm flex-1">
          <Field
            label={formatMessage("settings.aiLink.hopKeyLabel")}
            htmlFor={bearerId}
            hint={bearerHint(row)}
            error={error?.field === "bearer" ? error.message : null}
          >
            <SecretInput
              id={bearerId}
              value={row.bearer}
              autoComplete="off"
              disabled={locked}
              aria-label={formatMessage("settings.aiLink.hopKeyAriaLabel", { ordinal })}
              onChange={(event) => onPatch({ bearer: event.target.value })}
              onBlur={() => onBlurField("bearer")}
            />
          </Field>
        </div>
      </div>

      <SelectField
        id={modeId}
        label={formatMessage("settings.aiLink.hopModeLabel")}
        ariaLabel={formatMessage("settings.aiLink.hopModeAriaLabel", { ordinal })}
        value={row.mode}
        disabled={locked}
        choices={PROVIDER_MODES.map((mode) => ({ id: mode.id, label: mode.label }))}
        onChange={(mode) => onPatch({ mode })}
      />
    </fieldset>
  );
}

const PROBE_TONE: Record<string, string> = {
  ok: "text-ok",
  warn: "text-warn",
  danger: "text-danger",
  muted: "text-ink-muted",
};

/** Per-hop probe results from `POST /v1/provider/link/test` (`entries[]`). */
export function ChainProbeResult({
  cascadeOk,
  entries,
  checkedAtMs,
  chainPending,
}: {
  cascadeOk: boolean;
  entries: ProviderChainProbe[];
  /** `ProviderLinkTest.checkedAtMs`: when this answer was measured. */
  checkedAtMs?: number;
  /**
   * The 연결 순서 list below has unsaved edits.
   *
   * These rows are numbered by the order the SERVER tried, and that list is
   * the saved one. Add or remove a hop without saving and the same "3차" names
   * two different providers in one screen, so the table says which of the two
   * it is describing rather than letting the reader assume they match.
   */
  chainPending?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const rows = probeRows(entries);
  // Tone comes from the summary, not from `cascadeOk` alone: an instance whose
  // only hop is a mock mode has cascadeOk false and nothing wrong with it, so
  // it is drawn muted rather than as a warning about a failure that did not
  // happen (see cascadeProbeSummary).
  const summary = cascadeProbeSummary(cascadeOk, entries);
  return (
    <div className="flex flex-col gap-2" data-testid="chain-probe">
      <p
        role="status"
        data-tone={summary.tone}
        className={cn("text-meta", PROBE_TONE[summary.tone])}
      >
        {summary.text}
      </p>
      <dl className="flex flex-col overflow-hidden rounded-md border border-line">
        {rows.map((row) => (
          <div
            key={row.ordinal}
            className="flex min-w-0 flex-col gap-px border-b border-line p-2 last:border-b-0"
            data-testid="chain-probe-row"
            data-tone={row.tone}
          >
            <dt className="flex flex-wrap items-center gap-2">
              <span className="text-meta text-ink-muted" data-numeric>
                {row.ordinal}
              </span>
              <span className="min-w-0 break-all text-body text-ink">
                {row.endpointLabel}
              </span>
              {/* The same chip the hop list uses for 키 있음 / 꺼둠 / 저장 전.
                  One panel, one way of writing a status: a bare coloured word
                  two blocks under a bordered chip reads as two different kinds
                  of fact. */}
              <StatusChip tone={row.tone}>{row.label}</StatusChip>
            </dt>
            <dd className="min-w-0 break-words text-meta text-ink-muted">
              {row.detail}
            </dd>
          </div>
        ))}
      </dl>
      {(checkedAtMs !== undefined || chainPending) && (
        <p className="text-meta text-ink-muted" data-testid="chain-probe-scope">
          {checkedAtMs !== undefined && (
            <span data-numeric>
              {formatMessage("settings.aiLink.probeCheckedAt", {
                time: new Date(checkedAtMs).toLocaleString("ko-KR"),
              })}{" "}
            </span>
          )}
          {formatMessage(
            chainPending
              ? "settings.aiLink.probeOrderPending"
              : "settings.aiLink.probeOrderSaved"
          )}
        </p>
      )}
    </div>
  );
}

export function AiLinkChain({
  offline,
  onSaved,
  onPendingChange,
}: {
  offline: boolean;
  /**
   * The stored chain changed, so any probe result on screen now describes a
   * cascade that no longer exists. The singleton form already clears it on
   * save and unlink; this is the third path that had to.
   */
  onSaved?: () => void;
  /** Unsaved edits exist, so probe ordinals and list ordinals may disagree. */
  onPendingChange?: (pending: boolean) => void;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: CHAIN_KEY,
    queryFn: () => readChain(fetchProviderChain),
    retry: false,
  });

  // The draft is seeded from the server answer and then owned by the operator.
  // `loadedFor` is what makes that safe without an effect: a refetch that
  // returns the same rows must not throw away a half-typed hop, so the draft is
  // rebuilt only when a DIFFERENT answer arrives.
  const [draft, setDraft] = useState<ChainDraftRow[]>([]);
  const [loadedFor, setLoadedFor] = useState<ProviderChain | null>(null);
  // Which fields have had their turn. A row created one click ago has not
  // failed at anything, so its error is held back until the person leaves the
  // field or asks to save (see DraftRowError.message).
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  if (query.data !== undefined && query.data !== loadedFor) {
    setLoadedFor(query.data);
    setDraft(draftFromChain(query.data));
    setSeen(new Set());
  }

  function reload(chain: ProviderChain) {
    setLoadedFor(chain);
    setDraft(draftFromChain(chain));
    setSeen(new Set());
    client.setQueryData(CHAIN_KEY, chain);
    onSaved?.();
  }

  const save = useMutation({
    mutationFn: () => readChain(() => putProviderChain(draftToInput(draft))),
    onSuccess: reload,
  });

  const clear = useMutation({
    mutationFn: () => readChain(deleteProviderChain),
    onSuccess: reload,
  });

  const chain = query.data;
  const errors = draftErrors(draft);
  const dirty = chain === undefined ? false : draftIsDirty(draft, chain);

  useEffect(() => {
    onPendingChange?.(dirty);
  }, [dirty, onPendingChange]);

  const lines = [
    formatMessage("settings.aiLink.chainIntroFailover"),
    formatMessage("settings.aiLink.chainIntroBadRequest"),
  ];

  if (query.isPending) {
    return (
      <Subsection title={formatMessage("settings.aiLink.chainTitle")} lines={lines}>
        <Skeleton ready={false} rows={3} />
      </Subsection>
    );
  }

  if (query.isError || chain === undefined) {
    // A server that predates the endpoint is not a broken panel: it is a server
    // with one provider, which is exactly what the block above already shows.
    const notYet = chainErrorCopy(query.error);
    // …and on that server the intro lines are dropped, not just contradicted.
    // "첫 provider가 응답하지 않으면 다음 순서로 넘어갑니다." is present tense
    // about a behaviour this instance does not have, and leaving it above the
    // correction put two opposite sentences in one screen (measured on
    // momowebqa, light and dark). The correction is the whole answer here.
    return (
      <Subsection
        title={formatMessage("settings.aiLink.chainTitle")}
        lines={notYet !== null ? undefined : lines}
      >
        {notYet !== null ? (
          <p className="text-body text-ink-muted" data-testid="chain-unavailable">
            {notYet}
          </p>
        ) : isOperatorDenied(query.error) ? (
          <p className="text-body text-ink-muted" data-testid="chain-denied">
            {formatMessage("settings.aiLink.chainOperatorOnly")}
          </p>
        ) : (
          <InlineBanner
            message={errorMessage(query.error)}
            actionLabel={formatMessage("common.action.retry")}
            onAction={() => void query.refetch()}
            testId="chain-error"
          />
        )}
      </Subsection>
    );
  }

  const busy = save.isPending || clear.isPending;
  // 진행은 잠금이 아니다 (#1403 리뷰 H-1 / #1486 회전이 세운 문법). `busy` 는 이
  // 블록의 두 쓰기를 묶은 이름이라, 「전부 지우기」에 그대로 넘기면 그 버튼이
  // **자기가 켠 busy 로 자신을 잠근다** — 화면에 하나뿐인 진행 낱말이 opacity-50
  // 아래에서 죽고, 낭독은 「지우는 중, 사용 안 함」이 된다. 잠금으로 남는 것은
  // 저 쪽 쓰기(연결 순서 저장)뿐이다.
  const clearing = clear.isPending;
  const full = draft.length >= MAX_FALLBACK_HOPS;
  // The one condition that makes this block READ-ONLY rather than merely
  // unsaved: a PUT built from a draft that is missing an entry would delete
  // that entry, and its stored key with it.
  const unreadable = chainUnreadableCopy(chain);
  const readOnly = unreadable !== null;
  // 이 줄의 세 버튼이 세 문법을 쓰고 있었다 (#1541): 저장은 `aria-disabled`,
  // 전부 지우기도 `aria-disabled`, 그런데 추가만 native `disabled` 였다. 잠긴
  // 버튼이 tab order 를 떠나면 **왜 못 하는지**가 키보드로 닿지 않고(그 문장이
  // 바로 아래 서 있다), 초점을 쥔 채 잠기면 초점이 <body> 로 떨어진다
  // (#1403 / #1486).
  //
  // 이 버튼에는 진행이 없다 — 초안에 줄 하나를 더할 뿐 쓰기를 내지 않는다. 그래서
  // `busy` 는 여기서 **진짜 잠금**이다(날고 있는 PUT 밑에서 그 초안을 고치는 일은
  // 막아야 한다). 갈라낼 것이 없고, 문법만 옮긴다.
  const addLocked = full || busy || readOnly;
  const canSave = dirty && errors.size === 0 && !offline && !readOnly;
  const blocked = draftBlockedHint(draft, errors, offline);

  /**
   * 한 잠금에 한 문장 (#1542 규율). 순서는 오래 가는 사실부터다: 읽을 수 없는
   * 사슬은 이 블록 전체를 읽기 전용으로 만들고, 꽉 참은 이 버튼의 규칙이며,
   * 날고 있는 쓰기는 몇 백 밀리초 뒤 사라진다. 셋을 동시에 대면 어느 쪽도 답이
   * 아니게 된다.
   */
  function addLockReason(): string | undefined {
    if (readOnly) return CHAIN_UNREADABLE_NOTE_ID;
    if (full) return CHAIN_FULL_NOTE_ID;
    return busy ? CHAIN_BUSY_NOTE_ID : undefined;
  }

  return (
    <Subsection title={formatMessage("settings.aiLink.chainTitle")} lines={lines}>
      {unreadable !== null && (
        <InlineBanner
          message={unreadable}
          messageId={CHAIN_UNREADABLE_NOTE_ID}
          testId="chain-partial"
        />
      )}
      <p className="text-body text-ink-muted" data-testid="chain-summary">
        {chainSummary(chain)}
      </p>

      {/* One bordered group with hairline rows, head included: the head IS 1차,
          and a box per hop is the web-card AI-tell the radio group in
          SettingsFields already refuses for the same reason. */}
      <div
        className="flex flex-col overflow-hidden rounded-md border border-line"
        data-testid="chain-list"
      >
        <HeadRow chain={chain} />
        {draft.map((row, index) => {
          const error = errors.get(row.key);
          return (
          <HopRow
            key={row.key}
            row={row}
            index={index}
            error={
              error !== undefined && seen.has(`${row.key}:${error.field}`)
                ? error
                : undefined
            }
            busy={busy}
            locked={busy || readOnly}
            onPatch={(patch) =>
              setDraft((rows) => patchDraftRow(rows, row.key, patch))
            }
            onBlurField={(field) =>
              setSeen((current) => new Set(current).add(`${row.key}:${field}`))
            }
            onRemove={() => setDraft((rows) => removeDraftRow(rows, row.key))}
          />
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          aria-disabled={addLocked || undefined}
          // 잠긴 컨트롤은 사유를 든다. 이 버튼이 잠기는 사실은 셋이고, 이제 셋 다
          // 가리킬 문장을 갖는다 (#1559 — #1541 이 여기 남겨 둔 배선). 고르는
          // 규칙은 `addLockReason` 이 진다.
          aria-describedby={addLockReason()}
          className={cn(addLocked && "opacity-50")}
          onClick={() => {
            if (addLocked) return;
            setDraft((rows) => addDraftRow(rows));
          }}
          data-testid="chain-add"
        >
          {formatMessage("settings.aiLink.chainAddAction")}
        </Button>
        <SaveButton
          label={formatMessage("settings.aiLink.chainSaveAction")}
          canSave={canSave}
          busy={save.isPending}
          onSave={() => save.mutate()}
          testId="chain-save"
        />
        {chain.fallbackCount > 0 && !readOnly && (
          <ConfirmButton
            label={formatMessage("settings.aiLink.chainClearAction")}
            question={formatMessage("settings.aiLink.chainClearQuestion")}
            confirmLabel={formatMessage("settings.aiLink.chainClearConfirm")}
            disabled={offline || (busy && !clearing)}
            busy={clearing}
            // 「지우기」에는 한자어 동작명사가 없으므로 고유어 동사가 「-는 중」을
            // 쓴다 (#1501 정본: 명사가 있으면 「명사 + 중」, 없을 때만 이 꼴).
            busyLabel={formatMessage("settings.aiLink.chainClearing")}
            onConfirm={() => clear.mutate()}
            testId="chain-clear"
          />
        )}
      </div>

      {/* Position is the credential's identity on the server, so a saved hop
          cannot be moved without re-typing its key. That is a rule the list
          obeys silently otherwise: new rows land at the end and nothing on
          screen says why there is no way to move them. */}
      <p className="text-meta text-ink-muted" data-testid="chain-order-rule">
        {formatMessage("settings.aiLink.chainOrderRule")}
      </p>
      {/* ENGINE_HANDOFF X-15: the transition row in the timeline is built from
          a live frame and there is no REST history behind it, so a person who
          reloads sees nothing for a turn that really did fall over. ADR-0135 D1
          bans the silent switch, and an absence a reader would misread as "아무
          일도 없었다" is one. Said here, once, until X-15 lands. */}
      <p className="text-meta text-ink-muted" data-testid="chain-record-scope">
        {formatMessage("settings.aiLink.chainRecordScope")}
      </p>

      {full && (
        <p
          id={CHAIN_FULL_NOTE_ID}
          className="break-keep text-meta text-ink-muted"
          data-testid="chain-full"
        >
          {formatMessage("settings.aiLink.chainFullNote", { count: MAX_FALLBACK_HOPS })}
        </p>
      )}
      {/* 위 두 문장이 이미 서 있는 프레임에서는 그리지 않는다 — 화면에 세 사유가
          함께 서면 잠긴 버튼이 무엇 때문에 잠겼는지가 도로 사라진다. 서는 조건은
          `addLockReason` 이 이 id 를 고르는 조건과 같은 것이어야 하고, 그래야
          가리키는 곳에 문장이 있다. */}
      {busy && !full && !readOnly && (
        <p
          id={CHAIN_BUSY_NOTE_ID}
          className="break-keep text-meta text-ink-muted"
          data-testid="chain-busy"
        >
          {formatMessage("settings.aiLink.chainBusyNote")}
        </p>
      )}
      {/* Offline is named where the button is, not only in the route banner at
          the top of the page: this block is the foot of a tall panel, and by
          the time a person reaches it the reason their save does nothing has
          scrolled off screen. */}
      {dirty && errors.size === 0 && !save.isPending && !readOnly && (
        <p className="text-meta text-ink-muted" role="status" data-testid="chain-dirty">
          {chainDirtyHint(offline)}
        </p>
      )}
      {blocked !== null && !readOnly && (
        <p className="text-meta text-ink-muted" data-testid="chain-blocked">
          {blocked}
        </p>
      )}
      {save.isError && (
        <p className="text-meta text-danger" role="alert" data-testid="chain-save-error">
          {chainSaveMessage(save.error)}
        </p>
      )}
      {clear.isError && (
        <p className="text-meta text-danger" role="alert">
          {chainSaveMessage(clear.error)}
        </p>
      )}
    </Subsection>
  );
}
