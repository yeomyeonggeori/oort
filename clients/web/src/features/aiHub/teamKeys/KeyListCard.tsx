import { useEffect, useRef, useState, type DragEvent } from "react";
import { ChevronDown, ChevronUp, KeyRound, Plus } from "lucide-react";
import { KEY_ROW_ANCHOR, KEYS_CARD_ANCHOR } from "@momo/core/features/inbox/keyAttention";
import { describeKeyExpiry } from "@momo/core/features/settings/keyLimits";
import {
  addProviderKey,
  checkProviderKeys,
  isStaleKeysError,
  KEY_REASON_KEYS,
  KEY_STATUS_KEYS,
  KEY_STATUS_TONE,
  keyCheckedText,
  keyCompanyName,
  keysErrorKey,
  keysLeadText,
  movedKeyOrder,
  onlyFirstKeyNote,
  orderProviderKeys,
  removeProviderKey,
  replaceProviderKey,
  withKeyOrder,
  type NewKeyPlace,
  type ProviderKey,
  type ProviderKeys,
} from "@momo/core/features/settings/providerKeys";
import { glossaryEntry } from "@momo/core/features/ai/aiHubModel";
import { errorMessageKey } from "@momo/core/features/settings/model";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { IconButton } from "@/design/ui/icon-button";
import { BlockedReason } from "@/features/common/BlockedReason";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { AiPill } from "@/features/settings/aiAccountsParts";
import { useLocaleService } from "@/i18n/useLocaleService";
import { KeyConsoleLink } from "../KeyConsoleLink";
import { KeyFace } from "./KeyFace";
import { KeyForm } from "./KeyForm";
import type { ProviderKeysHandle } from "./useProviderKeys";
import "./teamKeys.css";

// Reading this as: admin settings card (the team's AI keys) for the install operator on web + Tauri, density 6/10, motion 2/10.

const OFFLINE_NOTE_ID = "team-key-offline-note";

/** 열려 있는 자리. 바꾸는 키는 자리 번호로 잡는다: 키를 바꾸면 번호(`id`)가 새로 나온다. */
type Open = { readonly at: "add" } | { readonly at: "key"; readonly key: ProviderKey } | null;

export function KeyListCard({ handle, offline, usedBy }: {
  handle: ProviderKeysHandle;
  offline: boolean;
  /** 이 키로 답하던 것의 이름들. */
  usedBy: (key: ProviderKey) => readonly string[];
}) {
  const locale = useLocaleService();
  const { formatMessage } = locale;
  const { query, busy, write } = handle;
  const list = query.data;
  const [open, setOpen] = useState<Open>(null);
  const [removing, setRemoving] = useState<ProviderKey | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const [checking, setChecking] = useState(false);
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const focusNext = useRef<string | null>(null);

  // 자리가 닫히거나 줄이 옮겨진 뒤에는 누르던 단추로 초점을 돌려준다.
  useEffect(() => {
    if (focusNext.current === null) return;
    const target = cardRef.current?.querySelector<HTMLElement>(focusNext.current);
    if (!target) return;
    focusNext.current = null;
    target.focus({ preventScroll: true });
  });

  const offlineNoteId = offline ? OFFLINE_NOTE_ID : undefined;
  const stored = list?.keys.filter((key) => key.editable) ?? [];
  const rowSelector = (key: Pick<ProviderKey, "linkPosition">, part: string) => `[data-key-row="${key.linkPosition}"] [data-part="${part}"]`;

  function close() {
    focusNext.current = open?.at === "key" ? rowSelector(open.key, "change") : '[data-part="add"]';
    setOpen(null);
  }

  async function save(place: NewKeyPlace, typed: string): Promise<boolean> {
    const target = open?.at === "key" ? open.key : null;
    // 번호는 누른 그때의 목록에서 읽는다. 그사이 키가 바뀌었으면 자리가 같은 새 키를 바꾼다.
    const now = target && list?.keys.find((key) => key.linkPosition === target.linkPosition);
    // 누군가 그 키를 뺐으면 바꿀 것이 없다. 아는 회사의 키는 새로 넣는다.
    const send = now ?? (target?.company === "other" ? target : null);
    const next = await write(() => (send ? replaceProviderKey(send.id, typed) : addProviderKey(place, typed)));
    if (next === null) return false;
    const changed = next.keys.find((key) => key.id === next.changedKeyId);
    setProblem(null);
    setOpen(null);
    focusNext.current = changed ? rowSelector(changed, "change") : '[data-part="add"]';
    if (changed) setSaid(formatMessage("aiHub.keyList.saved", { company: keyCompanyName(changed), status: formatMessage(KEY_STATUS_KEYS[changed.status]) }));
    return true;
  }

  async function move(key: ProviderKey, to: ProviderKey | undefined, part?: "up" | "down") {
    if (!list || !to || busy || offline) return;
    const ids = movedKeyOrder(list.keys, key.id, to.id);
    if (ids === null) return;
    const guess = withKeyOrder(list, ids);
    const place = guess.keys.findIndex((one) => one.id === key.id) + 1;
    setProblem(null);
    if (part) {
      const last = ids.indexOf(key.id) === (part === "up" ? 0 : ids.length - 1);
      focusNext.current = rowSelector(key, last ? (part === "up" ? "down" : "up") : part);
    }
    try {
      await write(() => orderProviderKeys(ids), guess);
      setSaid(formatMessage("aiHub.keyList.moved", { company: keyCompanyName(key), place }));
    } catch (error) {
      setProblem(formatMessage(keysErrorKey(error)));
    }
  }

  async function recheck() {
    if (busy || offline) return;
    setProblem(null);
    setChecking(true);
    try {
      await write(() => checkProviderKeys(true));
    } catch (error) {
      setProblem(formatMessage(keysErrorKey(error)));
    } finally {
      setChecking(false);
    }
  }

  async function remove(key: ProviderKey) {
    setRemoveError(null);
    try {
      if ((await write(() => removeProviderKey(key.id))) === null) return;
      setRemoving(null);
      setOpen(null);
      focusNext.current = '[data-part="add"]';
    } catch (error) {
      if (!isStaleKeysError(error)) return setRemoveError(formatMessage(keysErrorKey(error)));
      setRemoving(null);
      setOpen(null);
      setProblem(formatMessage(keysErrorKey(error)));
    }
  }

  // 바꾸던 키가 목록에서 사라져도 친 것이 지워지지 않게 그 줄을 남겨 둔다.
  const gone = open?.at === "key" && list && !list.keys.some((key) => key.linkPosition === open.key.linkPosition) ? open.key : null;
  const rows = list ? [...list.keys, ...(gone ? [gone] : [])] : [];
  const names = removing ? usedBy(removing) : [];
  const lead = list ? keysLeadText(formatMessage, list) : null;
  const draggable = stored.length > 1 && !offline && !busy && open === null;

  return (
    <div ref={cardRef}>
    <Card
      role="group"
      aria-labelledby={KEYS_CARD_ANCHOR}
      className="team-keys flex min-w-0 scroll-mt-4 flex-col gap-2 p-card"
      data-testid="ai-hub-pane-teamKeys"
    >
      <CardHead
        icon={<KeyRound aria-hidden="true" />}
        title={formatMessage(glossaryEntry("teamAiKey").termKey)}
        titleId={KEYS_CARD_ANCHOR}
        trailing={
          stored.length > 0 ? (
            <Button type="button" variant="ghost" size="sm" className="tap-target" busy={checking} aria-disabled={offline || undefined} aria-describedby={offlineNoteId}
              onClick={() => void recheck()} data-testid="team-keys-recheck">
              {formatMessage(checking ? "aiHub.teamKeys.checking" : "aiHub.teamKeys.recheck")}
            </Button>
          ) : undefined
        }
      />
      {query.isPending ? (
        <Skeleton ready={false} rows={3} className="py-3" />
      ) : !list ? (
        <InlineBanner
          message={formatMessage(errorMessageKey(query.error))}
          actionLabel={formatMessage("aiHub.teamKeys.retry")}
          onAction={() => void query.refetch()}
          testId="ai-team-keys-error"
        />
      ) : (
        <>
          <p className="break-keep text-label text-ink-muted empty:hidden" aria-live="polite" data-testid="team-keys-lead">
            {lead}
          </p>
          {problem && (
            <p role="alert" className="break-keep text-meta text-danger" data-testid="team-keys-problem">
              {problem}
            </p>
          )}
          {rows.length > 0 && (
            <ol className="@container flex min-w-0 flex-col" aria-label={formatMessage("aiHub.teamKeys.keysHeading")} data-testid="team-keys-list">
              {rows.map((key, index) => {
                const at = stored.findIndex((one) => one.id === key.id);
                const many = list.keys.length > 1;
                return (
                  <KeyRow
                    key={key.linkPosition}
                    row={key}
                    place={many && key !== gone ? index + 1 : null}
                    note={onlyFirstKeyNote(list, index) && usedBy(key).length === 0 ? formatMessage("aiHub.keyList.onlyFirst") : null}
                    up={many && at >= 0 ? () => void move(key, stored[at - 1], "up") : null}
                    down={many && at >= 0 ? () => void move(key, stored[at + 1], "down") : null}
                    isFirst={at === 0}
                    isLast={at === stored.length - 1}
                    locked={offline || busy}
                    offlineNoteId={offlineNoteId}
                    opened={open?.at === "key" && open.key.linkPosition === key.linkPosition}
                    onChange={() => setOpen({ at: "key", key })}
                    drop={over === key.id && dragged !== null && movedKeyOrder(list.keys, dragged, key.id) !== null}
                    drag={
                      draggable && key.editable
                        ? {
                            draggable: true,
                            onDragStart: (event) => {
                              event.dataTransfer.effectAllowed = "move";
                              event.dataTransfer.setData("text/plain", keyCompanyName(key));
                              setDragged(key.id);
                            },
                            onDragOver: (event) => {
                              if (dragged === null) return;
                              event.preventDefault();
                              if (over !== key.id) setOver(key.id);
                            },
                            onDrop: (event) => {
                              event.preventDefault();
                              const from = stored.find((one) => one.id === dragged);
                              setDragged(null);
                              setOver(null);
                              if (from) void move(from, key);
                            },
                            onDragEnd: () => {
                              setDragged(null);
                              setOver(null);
                            },
                          }
                        : undefined
                    }
                  >
                    <KeyForm
                      company={key.company}
                      name={keyCompanyName(key)}
                      busy={busy}
                      offlineNoteId={offlineNoteId}
                      onSave={save}
                      onClose={close}
                      onRemove={key === gone ? undefined : () => {
                        setRemoveError(null);
                        setRemoving(key);
                      }}
                    />
                  </KeyRow>
                );
              })}
            </ol>
          )}
          {open?.at === "add" ? (
            <KeyForm busy={busy} offlineNoteId={offlineNoteId} onSave={save} onClose={close} />
          ) : (
            <Button type="button" variant="ghost" className="team-key-add" aria-disabled={offline || undefined} aria-describedby={offlineNoteId}
              onClick={() => !offline && setOpen({ at: "add" })} data-part="add" data-testid="team-key-add">
              <Plus aria-hidden="true" />
              {formatMessage("aiHub.keyList.add")}
            </Button>
          )}
          {offline && (
            <p id={OFFLINE_NOTE_ID} className="break-keep text-meta text-ink-muted" data-testid="team-keys-offline">
              <BlockedReason frame="changeAiLink" />
            </p>
          )}
          <span role="status" className="sr-only">{said}</span>
        </>
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(next) => !next && setRemoving(null)}
        opener={cardRef.current?.querySelector<HTMLElement>('[data-testid="team-key-remove"]')}
        title={removing ? formatMessage("aiHub.keyList.removeTitle", { company: keyCompanyName(removing) }) : ""}
        description={removing ? removeLine(formatMessage, list, names) : undefined}
        tone="destructive"
        confirmLabel={formatMessage("aiHub.keyList.remove")}
        busyLabel={formatMessage("aiHub.keyList.remove")}
        cancelLabel={formatMessage("common.action.cancel")}
        busy={busy}
        error={removeError}
        lockedReason={offline ? <BlockedReason frame="changeAiLink" /> : undefined}
        onConfirm={() => removing && void remove(removing)}
        testId="team-key-remove-dialog"
      />
    </Card>
    </div>
  );
}

/** 그 키로 답하던 것이 무엇인지 한 줄. 마지막 키면 그 뒤에 무슨 일이 있는지도 말한다. */
function removeLine(formatMessage: ReturnType<typeof useLocaleService>["formatMessage"], list: ProviderKeys | undefined, names: readonly string[]): string {
  if (names.length === 0) return formatMessage("aiHub.keyList.removeUnused");
  const last = list !== undefined && list.keys.filter((key) => key.enabled).length < 2;
  return formatMessage("aiHub.keyList.removeUsed", { names: names.join(", "), last: last ? "yes" : "no" });
}

interface DragProps {
  readonly draggable: true;
  readonly onDragStart: (event: DragEvent<HTMLElement>) => void;
  readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
  readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  readonly onDragEnd: () => void;
}

function KeyRow({ row, place, note, up, down, isFirst, isLast, locked, offlineNoteId, opened, onChange, drop, drag, children }: {
  row: ProviderKey;
  place: number | null;
  note: string | null;
  up: (() => void) | null;
  down: (() => void) | null;
  isFirst: boolean;
  isLast: boolean;
  locked: boolean;
  offlineNoteId: string | undefined;
  opened: boolean;
  onChange: () => void;
  drop: boolean;
  drag: DragProps | undefined;
  /** 이 줄에서 열리는 「키 바꾸기」. */
  children: React.ReactNode;
}) {
  const locale = useLocaleService();
  const { formatMessage } = locale;
  const company = keyCompanyName(row);
  const nowMs = Date.now();
  const expiry = describeKeyExpiry(row.keyExpiresAtMs, nowMs, locale);
  const facts = [
    row.last4 ? `···· ${row.last4}` : null,
    row.id === "environment" ? formatMessage("aiHub.keyList.fromServer") : keyCheckedText(formatMessage, row, nowMs),
    row.reason && row.id !== "environment" ? formatMessage(KEY_REASON_KEYS[row.reason]) : null,
    note,
  ].filter(Boolean);
  return (
    <li id={`${KEY_ROW_ANCHOR}${row.id}`} tabIndex={-1} className="team-key" data-key-row={row.linkPosition} data-drop={drop ? "" : undefined} data-testid="team-key-row" {...drag}>
      <div className="team-key-line">
        {place !== null && <span className="team-key-place" data-numeric>{place}</span>}
        <KeyFace company={row.company} name={company} />
        <div className="team-key-who">
          <b className="break-keep text-body font-semibold text-ink wrap-anywhere">{company}</b>
          <span className="break-keep text-meta text-ink-muted" data-numeric data-testid="team-key-facts">{facts.join(" · ")}</span>
        </div>
        <span className="team-key-state">
          {!row.enabled ? (
            <AiPill tone="mute">{formatMessage("aiHub.teamKeys.hopOff")}</AiPill>
          ) : (
            <span data-testid="team-key-status" data-status={row.status}>
              <AiPill tone={KEY_STATUS_TONE[row.status]}>{formatMessage(KEY_STATUS_KEYS[row.status])}</AiPill>
            </span>
          )}
          {expiry && expiry.kind !== "later" && <AiPill tone={expiry.tone}>{expiry.text}</AiPill>}
        </span>
        {row.editable && (
          <div className="team-key-actions">
            {!opened && (
              <Button type="button" variant="secondary" size="sm" className="tap-target" aria-disabled={locked || undefined} aria-describedby={offlineNoteId}
                onClick={() => !locked && onChange()} data-part="change" data-testid="team-key-change">
                {formatMessage("aiHub.teamKeys.changeKey")}
              </Button>
            )}
            {up && down && (
              <span className="ms-auto flex">
                <IconButton label={formatMessage("aiHub.keyList.moveUp", { company })} className="tap-target" disabled={isFirst} aria-disabled={locked || undefined} onClick={up} data-part="up" data-testid="team-key-up">
                  <ChevronUp className="size-4" aria-hidden="true" />
                </IconButton>
                <IconButton label={formatMessage("aiHub.keyList.moveDown", { company })} className="tap-target" disabled={isLast} aria-disabled={locked || undefined} onClick={down} data-part="down" data-testid="team-key-down">
                  <ChevronDown className="size-4" aria-hidden="true" />
                </IconButton>
              </span>
            )}
          </div>
        )}
        {row.status === "no_credit" && (
          <div className="team-key-credit">
            <KeyConsoleLink testId="team-key-credit" baseUrl={row.endpointLabel} label={formatMessage("aiHub.keyList.credit", { company })} />
          </div>
        )}
      </div>
      {opened && children}
    </li>
  );
}
