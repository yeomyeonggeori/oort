import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Check, ChevronDown } from "lucide-react";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { agoWords, doneWords } from "@momo/core/features/moderation/desk";
import { deskKey, fetchCases, type CaseLine } from "@momo/core/features/moderation/deskList";
import { uuidEq } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { ListRow } from "@/design/ui/list-row";
import { ComettoPicture } from "@/design/brand/ComettoPicture";
import { useMovedGuard } from "@/features/common/arrivalGuard";
import { LoadFailureBox, LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { Skeleton } from "@/features/common/States";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { useGuardedInfiniteQuery } from "@/lib/useGuardedCachedQuery";
import { CaseActions } from "./CaseActions";
import { CaseContent, CaseHead } from "./CaseParts";
import { useCase, useCaseLine, useWhose, type CaseEnd } from "./useCase";
import { useOpenReports } from "./useOpenReports";
import { usePressGuard } from "./usePressGuard";
import { useSeen } from "./useSeen";
import "./report.css";
import "./desk.css";

// Reading this as: a docked review queue inside the inbox for workspace admins on web+Tauri, density 6/10, motion 2/10.

// =============================================================================
// 처리함 (ADR-0241 D7 · D11, 시안 「신고와 차단」 물음 4의 A). 인박스의 「신고」 칸이다. 오래된 것이 위이고, 다 펴진 카드에서 그 자리에 끝낸다.
//
// 연 카드는 목록에서 빠져도 그 자리에 둔다. 내가 끝낸 것은 무엇을 했는지 말하고 접히고, 남이 먼저 끝낸 것은 누가 무엇을 했는지 보인 뒤 「확인」으로
// 거둔다. 남은 수는 서버가 세므로 거두지 않은 카드가 수에 남지는 않는다.
// =============================================================================

/** 끝난 말을 보여 두는 시간과, 접히는 시간(`--motion-standard`). */
const DONE_STAY_MS = 1300;
const FOLD_MS = 240;
/** 한 카드의 답이 이만큼 늦으면 아래의 카드를 더 기다리게 하지 않는다. */
const SLOW_MS = 1500;
const NONE: ReadonlySet<string> = new Set();
const plus = (id: string) => (now: ReadonlySet<string>) => (now.has(id) ? now : new Set(now).add(id));

export function ReportsDesk() {
  const t = useFormatMessage();
  const open = useOpenReports();
  const list = useRef<HTMLDivElement>(null);
  const guard = useMovedGuard(list);
  const [held, setHeld] = useState<ReadonlyMap<string, CaseLine>>(new Map());
  const [left, setLeft] = useState(NONE);
  const [settled, setSettled] = useState(NONE);

  const lines = useMemo(() => {
    const all = new Map(held);
    for (const line of open.data?.pages.flatMap((page) => page?.cases ?? []) ?? []) all.set(line.id, line);
    return [...all.values()].filter(({ id }) => !left.has(id)).sort((a, b) => a.openedAtMs - b.openedAtMs || (a.id < b.id ? -1 : 1));
  }, [open.data, held, left]);
  const ids = lines.map(({ id }) => id);
  const waiting = lines.find(({ id }) => held.has(id) && !settled.has(id))?.id;
  const seen = useSeen(list, ids, { busy: waiting !== undefined, one: true });
  // 연 카드는 붙들어 둔다: 서버의 목록에서 빠져도 끝이 어떻게 났는지 말할 자리가 있다.
  useEffect(() => {
    const fresh = lines.filter(({ id }) => seen.has(id) && !held.has(id));
    if (fresh.length > 0) setHeld(new Map([...held, ...fresh.map((line) => [line.id, line] as const)]));
  }, [seen, lines, held]);
  const settle = useCallback((id: string) => setSettled(plus(id)), []);
  useEffect(() => {
    if (waiting === undefined) return;
    const timer = setTimeout(() => settle(waiting), SLOW_MS);
    return () => clearTimeout(timer);
  }, [waiting, settle]);

  // 카드가 빠지면 초점은 다음 카드의 「더 보기」로, 없으면 앞 카드로, 하나도 없으면 목록으로 간다. 결정 단추에는 앉히지 않는다: 이어서 누른
  // Enter가 다음 신고를 끝내지 않게. 다른 곳을 쓰고 있었으면 빼앗지 않는다.
  const leave = (id: string) => {
    const card = (of: string | undefined) => (of === undefined ? null : (list.current?.querySelector<HTMLElement>(`[data-case="${of}"]`) ?? null));
    const at = document.activeElement;
    if (at === document.body || card(id)?.contains(at)) {
      const index = ids.indexOf(id);
      const next = card(ids[index + 1] ?? ids[index - 1]);
      (next?.querySelector<HTMLElement>("[data-more]") ?? next ?? list.current)?.focus({ preventScroll: next === null });
    }
    setLeft(plus(id));
  };

  const failed = open.isError && !open.data;
  return (
    <div ref={list} tabIndex={-1} className="desk focus-visible:focus-ring" data-testid="reports-desk" {...guard}>
      {failed ? (
        <div className="desk-none">
          <LoadFailureBox titleKey={CONNECTION_KEYS.loadReportsTitle} cause={loadCauseOf(open.error)} onRetry={() => void open.refetch()} testId="desk-failed" />
        </div>
      ) : open.data === undefined ? (
        [0, 1].map((key) => <CaseWaiting key={key} />)
      ) : lines.length === 0 ? (
        <div className="desk-none" data-testid="desk-empty">
          <ComettoPicture px={56} className="desk-face" />
          <p className="text-heading font-bold text-ink">{t("moderation.desk.empty")}</p>
        </div>
      ) : (
        lines.map(({ id }) => <OpenCase key={id} id={id} open={seen.has(id)} onSettled={settle} onLeave={leave} />)
      )}
      {!failed && open.hasNextPage && <MoreButton query={open} />}
      <EndedCases list={list} />
    </div>
  );
}

function MoreButton({ query }: { query: Pick<ReturnType<typeof useOpenReports>, "fetchNextPage" | "isFetchingNextPage" | "isFetchNextPageError" | "lastError"> }) {
  const t = useFormatMessage();
  return (
    <div className="flex flex-col items-start gap-2 pb-4">
      {query.isFetchNextPageError && <LoadFailureNote titleKey={CONNECTION_KEYS.loadInboxMoreTitle} cause={loadCauseOf(query.lastError)} />}
      <Button type="button" size="sm" variant="secondary" className="tap-target" busy={query.isFetchingNextPage} onClick={query.fetchNextPage} data-testid="desk-load-more">
        {t(query.isFetchNextPageError ? "common.action.retry" : "inbox.action.loadMore")}
      </Button>
    </div>
  );
}

/** 아직 안 읽은 카드. 진짜 카드만 한 키로 서야 화면 밖의 것까지 열어 보지 않는다. */
function CaseWaiting({ id }: { id?: string }) {
  return (
    <div className="desk-slot">
      <Card data-case={id} tabIndex={-1} aria-busy="true" className="desk-card">
        <Skeleton ready={false} rows={5} />
      </Card>
    </div>
  );
}

function OpenCase({ id, open, onSettled, onLeave }: { id: string; open: boolean; onSettled: (id: string) => void; onLeave: (id: string) => void }) {
  const t = useFormatMessage();
  const { session } = useSession();
  const nameId = useId();
  const query = useCase(id, open);
  const c = query.data;
  const [pressed, setPressed] = useState<CaseEnd | null>(null);
  const [leaving, setLeaving] = useState(false);

  // 누르지 않았는데 끝나 있으면 남이 끝냈거나, 다른 기기의 내가 끝냈다.
  const passed: CaseEnd | null = c === undefined || c.outcome === null ? null : { mine: uuidEq(c.ended?.by?.memberId ?? "", session.member.id), outcome: c.outcome, by: c.ended?.by?.name };
  const end = pressed ?? passed;
  const mine = end?.mine === true;
  const guard = usePressGuard(c === undefined ? "waiting" : end === null ? "open" : "ended");

  const settled = open && !query.isPending;
  useEffect(() => {
    if (settled) onSettled(id);
  }, [settled, id, onSettled]);
  useEffect(() => {
    if (!mine) return;
    const timer = setTimeout(() => setLeaving(true), DONE_STAY_MS);
    return () => clearTimeout(timer);
  }, [mine]);
  const gone = useRef(onLeave);
  useLayoutEffect(() => {
    gone.current = onLeave;
  });
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => gone.current(id), FOLD_MS);
    return () => clearTimeout(timer);
  }, [leaving, id]);

  if (query.denied) {
    return (
      <div className="desk-slot" data-leaving={leaving ? "" : undefined}>
        <div className="desk-fold">
          <Card role="article" data-case={id} data-decision="" className="desk-card" data-testid="case-missing">
            <CaseOver title={t("moderation.desk.missing")} onSeen={() => setLeaving(true)} />
          </Card>
        </div>
      </div>
    );
  }
  if (c === undefined) {
    if (!query.isError) return <CaseWaiting id={id} />;
    return (
      <div className="desk-slot">
        <Card role="article" data-case={id} className="desk-card">
          <LoadFailureNote titleKey={CONNECTION_KEYS.loadReportsTitle} cause={loadCauseOf(query.error)} onRetry={() => void query.refetch()} separator={false} testId="case-failed" />
        </Card>
      </div>
    );
  }
  const words = end && doneWords(c, end.outcome);
  return (
    <div className="desk-slot" data-leaving={leaving ? "" : undefined}>
      <div className="desk-fold">
        <Card
          role="article"
          aria-labelledby={nameId}
          tabIndex={-1}
          data-case={id}
          // 카드 안의 누름은 모두 이 신고를 끝낼 수 있다. 윗 카드가 빠져 손 밑으로 막 올라온 카드의 누름은 버린다(`useMovedGuard`).
          data-decision=""
          data-over={mine ? "" : undefined}
          onClickCapture={guard}
          className="desk-card focus-visible:focus-ring"
          data-testid="case-card"
        >
          <CaseHead c={c} nameId={nameId} />
          <CaseContent c={c} />
          {words === null ? (
            <CaseActions c={c} seen="open" onEnd={setPressed} />
          ) : mine ? (
            <CaseDone>{t(words.key, words.values as never)}</CaseDone>
          ) : (
            <CaseOver title={end!.by === undefined ? t("moderation.desk.raced") : t("moderation.desk.racedBy", { name: end!.by })} detail={t(words.key, words.values as never)} onSeen={() => setLeaving(true)} />
          )}
        </Card>
      </div>
    </div>
  );
}

/** 누른 단추가 결과로 바뀌면 초점이 갈 곳이 없다. 아무도 쓰고 있지 않을 때만 결과가 받는다. */
function useTakesFocus(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (document.activeElement === document.body) ref.current?.focus({ preventScroll: true });
  }, [ref]);
}

/** 내가 끝냈다. 무엇을 했는지 한 줄로 말하고 곧 접힌다. */
function CaseDone({ children }: { children: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useTakesFocus(ref);
  return (
    <p ref={ref} tabIndex={-1} role="status" className="desk-over desk-done text-body font-bold text-ink focus-visible:focus-ring" data-testid="case-done">
      <Check aria-hidden="true" className="text-ok" />
      {children}
    </p>
  );
}

/** 남이 먼저 끝냈다(또는 이제 볼 수 없다). 읽었다고 할 때까지 서 있다. */
function CaseOver({ title, detail, onSeen }: { title: string; detail?: string; onSeen: () => void }) {
  const t = useFormatMessage();
  const ref = useRef<HTMLButtonElement>(null);
  useTakesFocus(ref);
  return (
    <div className="desk-over flex min-w-0 items-center gap-3" data-testid="case-raced">
      {detail !== undefined && (
        <span aria-hidden="true" className="report-mark bg-ok-soft text-ok">
          <Check />
        </span>
      )}
      <div role="status" className="flex min-w-0 flex-1 flex-col">
        <b className="text-label font-bold text-ink">{title}</b>
        {detail !== undefined && <span className="desk-small text-ink-muted">{detail}</span>}
      </div>
      <Button ref={ref} type="button" size="sm" variant="secondary" className="tap-target" onClick={onSeen} data-testid="case-seen">
        {t("appRuns.notice.ok")}
      </Button>
    </div>
  );
}

// ---- 끝난 신고 --------------------------------------------------------------------------------------------------------------------

/** 맨 아래에 접혀 있다. 목록을 읽는 것은 열어 본 것이 아니고, 펴서 화면에 보인 줄만 하나씩 읽는다. */
function EndedCases({ list }: { list: RefObject<HTMLElement | null> }) {
  const t = useFormatMessage();
  const { workspaceId, session } = useSession();
  const [open, setOpen] = useState(false);
  const rowsId = useId();
  const query = useGuardedInfiniteQuery({
    queryKey: [...deskKey(workspaceId, session.member.id), "ended"],
    scopeLength: 2,
    queryFn: ({ pageParam }) => fetchCases(workspaceId, "ended", pageParam),
    initialPageParam: undefined,
    getNextPageParam: (last) => last?.next,
  });
  const ids = query.data?.pages.flatMap((page) => page?.cases.map(({ id }) => id) ?? []) ?? [];
  const seen = useSeen(list, open ? ids : []);
  if (ids.length === 0) return null;
  return (
    <section className="desk-ended">
      <Button
        type="button"
        size="sm"
        variant="ghost"
        aria-expanded={open}
        aria-controls={open ? rowsId : undefined}
        onClick={() => setOpen(!open)}
        className="tap-target px-4 text-ink-muted"
        data-testid="desk-ended"
      >
        {t("moderation.desk.ended")}
        {/* 모두 몇인지는 서버가 주지 않는다. 받은 것보다 더 있으면 더 있다고만 한다. */}
        <span data-numeric>{`${ids.length}${query.hasNextPage ? "+" : ""}`}</span>
        <ChevronDown aria-hidden="true" className={cn(open && "rotate-180")} />
      </Button>
      {open && (
        <ul id={rowsId} className="flex flex-col">
          {ids.map((id) => (
            <EndedCase key={id} id={id} open={seen.has(id)} />
          ))}
        </ul>
      )}
      {open && query.hasNextPage && <MoreButton query={query} />}
    </section>
  );
}

/** 끝난 신고 한 줄. 누르면 그때의 글과 메모가 펴지고, 「그대로 두기」였으면 비울 때까지 마저 지우거나 내보낼 수 있다(D7). */
function EndedCase({ id, open }: { id: string; open: boolean }) {
  const query = useCase(id, open);
  if (query.data !== undefined) return <EndedRow c={query.data} />;
  if (query.denied) return null;
  return (
    <li data-case={id} aria-busy={!query.isError} className="desk-row">
      {query.isError ? <LoadFailureNote titleKey={CONNECTION_KEYS.loadReportsTitle} cause={loadCauseOf(query.error)} onRetry={() => void query.refetch()} separator={false} /> : <Skeleton ready={false} rows={1} className="w-full" />}
    </li>
  );
}

function EndedRow({ c }: { c: NonNullable<ReturnType<typeof useCase>["data"]> }) {
  const locale = useLocaleService();
  const t = locale.formatMessage;
  const [shown, setShown] = useState(false);
  const row = useRef<HTMLButtonElement>(null);
  const boxId = useId();
  const where = useCaseLine(c);
  const words = doneWords(c, c.outcome ?? "");
  const line = [t(words.key, words.values as never), c.ended?.by?.name, c.ended && agoWords(locale, c.ended.atMs, Date.now())].filter(Boolean).join(" · ");
  return (
    <ListRow
      ref={row}
      itemTestId="case-ended"
      className="rounded-lg"
      aria-expanded={shown}
      aria-controls={shown ? boxId : undefined}
      onClick={() => setShown(!shown)}
      leading={<MemberAvatar member={useWhose(c)} />}
      title={<b className={cn("truncate font-semibold", c.whose.agent && "text-agent")}>{c.whose.name}</b>}
      subtitle={<span aria-live="polite">{line}</span>}
      trailing={<ChevronDown aria-hidden="true" className={cn("size-4 text-ink-muted", shown && "rotate-180")} />}
      after={
        shown && (
          <div id={boxId} className="desk-again">
            <p className="desk-small text-ink-muted">{where}</p>
            <CaseContent c={c} />
            {c.outcome === "kept" && <CaseActions c={c} seen="kept" onEnd={() => row.current?.focus({ preventScroll: true })} />}
          </div>
        )
      }
    />
  );
}
