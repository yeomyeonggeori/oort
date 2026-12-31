import { forwardRef, type ReactNode } from "react";
import { KeyRound, Loader2, Lock, MoreHorizontal, WifiOff, X } from "lucide-react";
import { teamKeyLogoTool } from "@momo/core/features/ai/aiHubModel";
import type { AiPillTone } from "@momo/core/features/settings/aiLinkPill";
import { literalSegments } from "@momo/core/features/settings/teamKeyForm";
import { cn } from "@/design/lib/cn";
import { IconButton } from "@/design/ui/icon-button";
import { BlockedReason } from "@/features/common/BlockedReason";
import { ToolMarkGraphic } from "@/features/aiHub/tools/toolCardParts";
import { resolveToolLogo } from "@/features/aiHub/tools/toolLogoCatalog";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// AI의 부품 (#2877). 시안: claudedocs/ai-accounts/mockups.html §1·§6.
//
// 목록은 평평한 행이고(카드로 싸지 않음) 곁판만 `sheet` 판이다(제안서 §3.1).
// 줄 하나는 「로고 · 이름과 라벨 · 출처 알약 · 상태 · 작은 사용량 · ⋯」이다. 줄의
// 격자는 tokens.css `ai-acct-row`가 진다(그릇 폭으로 접힌다).
// =============================================================================

/**
 * 시안 `.pill`. 색만으로 전하지 않는다: 알약 안에 늘 낱말이 있다. 색 갈래와
 * 낱말의 판정은 코어(`aiLinkPill.ts`, #2941)가 정한다. 그릇은 뜻이 있는 색에만 선다: 보통(`mute`)은 그릇 없는 글자다(#8108).
 */
export type { AiPillTone } from "@momo/core/features/settings/aiLinkPill";

const PILL_TONE: Record<AiPillTone, string> = {
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  bad: "bg-danger-soft text-danger",
  mute: "px-0 text-meta font-normal text-ink-muted",
  run: "bg-agent-soft text-agent",
};

export function AiPill({ tone, children }: { tone: AiPillTone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex w-max items-center gap-1 whitespace-nowrap rounded-full px-2 py-1 text-timestamp font-semibold leading-none",
        PILL_TONE[tone]
      )}
      data-tone={tone}
    >
      {tone === "run" && <Loader2 aria-hidden="true" className="spinner-busy size-3 shrink-0" />}
      {children}
    </span>
  );
}

/** 시안 `.src`: 출처 알약(구독 / API 키 / 내부용). */
/** 출처 배지(「API 키」·「구독」). 좁은 줄에서 글자 단위로 세로로 깨지지 않게 줄지 않고 한 줄로 선다(design-review #2961 H2). */
export function AiSource({ children }: { children: ReactNode }) {
  return (
    <span className="me-1 inline-flex shrink-0 whitespace-nowrap rounded-sm bg-muted-soft px-1 py-px text-timestamp font-semibold text-ink-muted">
      {children}
    </span>
  );
}

/** 시안 `.lg`: 로고 칸. 코딩 도구(`tool`)는 공식 표식을, 그 밖은 글자 한두 개를 싣는다. */
export function AiLogo({
  tool,
  mark,
  large = false,
  small = false,
}: {
  /** 공용 코딩 도구 식별자(`LOCAL_TOOL_IDS`). 표식이 있으면 공식 표식, 없으면 `mark` 글자. */
  tool?: string;
  mark: ReactNode;
  large?: boolean;
  /** 채팅 연결 카드의 줄(시안 `.lg` 30, #2944). */
  small?: boolean;
}) {
  const logo = resolveToolLogo(tool);
  return (
    <span
      aria-hidden="true"
      data-tool-mark={tool}
      data-tool-mark-kind={tool ? (logo ? "logo" : "text") : undefined}
      className={cn(
        "grid shrink-0 place-items-center border font-bold text-ink",
        logo?.plated ? "border-transparent" : "border-line",
        large
          ? "ai-logo-lg rounded-lg text-body"
          : small
            ? "ai-logo-sm rounded-md text-meta"
            : "ai-logo rounded-md text-meta",
        !logo?.plated && (large ? "bg-surface" : "bg-surface-muted")
      )}
    >
      {logo && tool ? <ToolMarkGraphic tool={tool} logo={logo} fill={logo.plated} /> : mark}
    </span>
  );
}

/**
 * 팀 AI 키 줄의 회사 표식(#8030). 받아 둔 공식 표식이 있는 회사만 표식을, 없는 회사와 모르는 주소는 같은 칸에 열쇠를 싣는다.
 * 회사 이름 글이 늘 옆에 있어서 낭독에는 서지 않는다.
 */
export function TeamKeyLogo({ baseUrl }: { baseUrl: string }) {
  return (
    <AiLogo
      tool={teamKeyLogoTool(baseUrl) ?? undefined}
      mark={<KeyRound className="size-4 text-ink-muted" aria-hidden="true" />}
      small
    />
  );
}

/**
 * 키 넣기 창의 회사 칩 안 표식(#8030). 고른 칩은 잉크로 채워지므로 표식은 늘 면(`surface`) 위에 선다: 밝게 · 어둡게 판이
 * 그 바탕에 맞춰 만들어져 있다. 표식이 없는 회사의 칩은 열쇠를 싣는다.
 */
export function TeamKeyChipLogo({ baseUrl }: { baseUrl: string }) {
  const tool = teamKeyLogoTool(baseUrl);
  const logo = resolveToolLogo(tool ?? undefined);
  return (
    <span
      aria-hidden="true"
      data-tool-mark={tool ?? undefined}
      className="grid size-6 shrink-0 place-items-center rounded-full bg-surface text-ink-muted"
    >
      {logo && tool ? <ToolMarkGraphic tool={tool} logo={logo} /> : <KeyRound className="size-3" />}
    </span>
  );
}

/** 시안 `.sec-h`: 절 머리. 제목 · 범위(이 맥 / 이 서버) · 빈칸 · 자물쇠 · 행동. */
export function AiSectionHead({
  id,
  title,
  scope,
  locked = false,
  action,
}: {
  id: string;
  title: string;
  scope?: string;
  locked?: boolean;
  action?: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-3 border-b border-line pb-2">
      <h3 id={id} className="text-body font-bold text-ink">
        {title}
      </h3>
      {scope && <span className="text-meta text-ink-muted">{scope}</span>}
      <span className="flex-1" />
      {locked && (
        <span className="inline-flex items-center gap-1 text-meta text-ink-muted">
          <Lock className="size-3 shrink-0" aria-hidden="true" />
          {formatMessage("settings.aiAccounts.operatorOnly")}
        </span>
      )}
      {action}
    </div>
  );
}

/** 한 절. `aria-labelledby`로 머리 제목에 묶인다. */
export function AiSection({
  labelledBy,
  children,
  testId,
}: {
  labelledBy: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section className="flex min-w-0 flex-col" aria-labelledby={labelledBy} data-testid={testId}>
      {children}
    </section>
  );
}

/**
 * 시안 §6 「비어 있음」: 한 줄 + 한 행동. 가운데 그림이 아니라 줄 자리에 선다.
 */
export function AiLineRow({
  children,
  action,
  last = false,
  flush = false,
  testId,
  surface,
}: {
  children: ReactNode;
  action?: ReactNode;
  last?: boolean;
  /** 이미 안쪽이 있는 자리(첫 걸음) 안에서는 좌우를 더 들이지 않는다. */
  flush?: boolean;
  testId?: string;
  surface?: string;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-3 py-3 sm:flex-row sm:items-center",
        !flush && "px-2",
        !last && "border-b border-line"
      )}
      data-testid={testId}
      data-surface={surface}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1 break-keep text-body text-ink">{children}</div>
      {action && <div className="shrink-0 self-start sm:self-center">{action}</div>}
    </div>
  );
}

/** 시안 `.foot`. */
export function AiFoot({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <p id={id} className="break-keep pt-2 text-meta text-ink-muted">
      {children}
    </p>
  );
}

/**
 * 시안 `.acct`: 계정 줄. 줄 어디를 눌러도 곁판이 열리고, 키보드 길은 ⋯ 버튼
 * 하나다(줄 전체를 버튼으로 만들면 안에 버튼을 둘 수 없다).
 */
export const AiAccountRow = forwardRef<
  HTMLButtonElement,
  {
    mark: string;
    name: ReactNode;
    /** 이름 옆 표지(기본 ★). 이름이 말줄임으로 잘려도 사라지지 않게 칸 밖에 선다. */
    badge?: ReactNode;
    detail: ReactNode;
    state: ReactNode;
    use: ReactNode;
    moreLabel: string;
    selected: boolean;
    asideId: string;
    onOpen: () => void;
    testId?: string;
  }
>(function AiAccountRow(
  { mark, name, badge, detail, state, use, moreLabel, selected, asideId, onOpen, testId },
  moreRef
) {
  return (
    // 줄 클릭은 포인터의 지름길이고 같은 일을 ⋯ 버튼이 키보드로 한다.
    <div
      className={cn(
        "ai-acct-row cursor-pointer px-2 py-3",
        "row-wash border-b",
        selected ? "row-wash-open border-transparent" : "border-line"
      )}
      data-testid={testId}
      data-selected={selected ? "" : undefined}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("button,a")) return;
        onOpen();
      }}
    >
      <span data-slot="logo">
        <AiLogo mark={mark} />
      </span>
      <div data-slot="name" className="flex min-w-0 flex-col">
        <span className="flex min-w-0 items-center gap-1 text-body font-semibold text-ink">
          <span className="truncate">{name}</span>
          {badge}
        </span>
        <span className="truncate text-meta text-ink-muted">{detail}</span>
      </div>
      <div data-slot="state" className="flex min-w-0 flex-col gap-1 text-meta text-ink-muted">
        {state}
      </div>
      <div data-slot="use" className="min-w-0 text-meta text-ink-muted">
        {use}
      </div>
      <span data-slot="more" className="inline-flex">
        <IconButton
          ref={moreRef}
          size="sm"
          label={moreLabel}
          aria-expanded={selected}
          aria-controls={selected ? asideId : undefined}
          onClick={onOpen}
          className="ai-more tap-target rounded-md text-icon"
          data-testid={testId ? `${testId}-more` : undefined}
        >
          <MoreHorizontal className="size-4" aria-hidden="true" />
        </IconButton>
      </span>
    </div>
  );
});

/** 시안 `.aside`: 곁판. `sheet` 판 위에 `surface` 카드들이 선다. */
export function AiAside({
  id,
  label,
  mark,
  title,
  subtitle,
  onClose,
  headingRef,
  children,
  testId,
}: {
  id: string;
  label: string;
  mark: string;
  title: string;
  subtitle: string;
  onClose: () => void;
  headingRef?: React.Ref<HTMLHeadingElement>;
  children: ReactNode;
  testId?: string;
}) {
  const formatMessage = useFormatMessage();
  return (
    <aside
      id={id}
      aria-label={label}
      className="flex min-w-0 flex-col gap-4 rounded-xl bg-sheet p-4"
      data-testid={testId}
    >
      <div className="flex min-w-0 items-center gap-3">
        <AiLogo mark={mark} large />
        <div className="flex min-w-0 flex-1 flex-col">
          <h3
            ref={headingRef}
            tabIndex={-1}
            className="break-keep text-title font-bold text-ink focus-visible:focus-ring"
          >
            {title}
          </h3>
          <span className="break-keep text-meta text-ink-muted">{subtitle}</span>
        </div>
        <IconButton
          size="default"
          onClick={onClose}
          label={formatMessage("settings.aiAside.close")}
          className="tap-target rounded-md text-icon"
          data-testid={testId ? `${testId}-close` : undefined}
        >
          <X className="size-4" aria-hidden="true" />
        </IconButton>
      </div>
      {children}
    </aside>
  );
}

/** 시안 `.card`: 곁판 안의 카드. */
export function AiCard({
  title,
  trailing,
  children,
  testId,
}: {
  title: string;
  trailing?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg bg-surface p-4 shadow-sm" data-testid={testId}>
      <div className="flex min-w-0 items-center gap-2">
        <h4 className="flex-1 text-meta font-bold text-ink">{title}</h4>
        {trailing}
      </div>
      {children}
    </div>
  );
}

/**
 * 시안 §6 「오프라인」: 인라인 배너 하나(`.banner.warn`). 설정 셸의 일반 배너
 * 대신 선다. 이 페이지는 두 절이 서로 다르게 끊기므로(팀은 서버, 내 계정은 이 맥)
 * 일반 문장으로는 무엇을 쓸 수 있는지 말하지 못한다.
 */
export function AiOfflineBanner() {
  const formatMessage = useFormatMessage();
  return (
    <div
      className="flex min-w-0 items-start gap-3 rounded-md bg-warn-soft px-3 py-2 text-body text-ink"
      role="status"
      data-testid="ai-offline-banner"
    >
      <WifiOff className="mt-1 size-4 shrink-0 text-warn" aria-hidden="true" />
      <p className="min-w-0 break-keep">
        <b className="font-semibold"><BlockedReason frame="aiKeysLead" /></b>{" "}
        {formatMessage("settings.aiAccounts.offlineBannerBody")}
      </p>
    </div>
  );
}

/**
 * 「연결 확인」 결과 문장(#2975). 서버 환경 변수 이름은 그대로 쳐야 하는 글자라
 * 고정폭으로 그리고, 줄은 밑줄 뒤에서만 갈린다: `…LOO|PBACK`처럼 낱말 가운데서
 * 갈리지 않는다(design-review M1). 통째 nowrap은 390 폭 카드를 넘친다.
 * 설정 곁판과 채팅 연결 카드가 같이 쓴다.
 */
export function CheckSentence({ text }: { text: string }) {
  return (
    <>
      {literalSegments(text).map((seg, index) =>
        seg.literal ? (
          <code key={index} className="font-mono" data-slot="literal">
            {seg.text.split("_").map((piece, at, all) => (
              <span key={at}>
                {piece}
                {at < all.length - 1 && (
                  <>
                    _<wbr />
                  </>
                )}
              </span>
            ))}
          </code>
        ) : (
          seg.text
        )
      )}
    </>
  );
}

/**
 * provider가 밝힌 숫자 줄. 칸 안에서는 줄을 바꾸지 않고, 구분점은 다음 칸에 붙어
 * 줄 머리로 간다(줄 끝에 「198 남음 ·」이 매달리지 않게, design-review N2).
 */
export function CheckNumbers({ parts }: { parts: readonly string[] }) {
  return (
    <>
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 && " "}
          <span className="whitespace-nowrap">{index > 0 ? `· ${part}` : part}</span>
        </span>
      ))}
    </>
  );
}
