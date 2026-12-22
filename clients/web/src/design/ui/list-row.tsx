import {
  forwardRef,
  useId,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type LiHTMLAttributes,
  type ReactNode,
} from "react";
import { cn } from "@/design/lib/cn";
import { Card } from "./card";

// =============================================================================
// 목록 줄 · 묶음 (#5782, #5800).
//
// 사람·에이전트처럼 「누구」를 한 줄씩 늘어놓는 목록의 웹 부품이다. 폰의 `GroupLabel`·`GroupCard`·
// `ListRow`(docs/design-system/phone-sheets.md §4)를 웹 문법으로 옮겼고, 묶음 그릇은 설정의
// `SettingsSection`(머리글 + `Card` 하나 + 행 사이 선 하나)과 같은 모양이다 — 웹에 이미 있던 묶음 문법을
// 다시 쓴다(README 「옳은 답이 바로 옆에 있었다」).
//
//   ListGroup        묶음 머리글(작은 회색 글 + 수) 위, 그릇 하나 안에 줄들. 줄 사이는 `--line` 한 줄.
//   ListRow          앞 칸(아바타) · 두 층(제목 / 보조 한 줄) · 끝 칸(칩·표식). 줄 전체가 단추 하나다.
//   StaticListRow    같은 기하·두 층의 정적 변형(#5800). 줄 전체는 눌리지 않고 끝 칸에 따로 단추(⋯·추가)가 선다.
//   ListRowSkeleton  같은 줄을 같은 글자 역할의 줄 상자로 비워 둔 것 — 높이가 실제 줄과 같다.
//
// 높이 규칙: 줄의 높이는 **두 층의 줄 상자**(`h-lh text-body` + `h-lh text-meta`)가 정한다. 그래서 보조 줄은
// 비어 있거나 대체 글꼴(이모지)이 섞여도 늘 같은 한 줄 높이이고, 셋째 줄을 더하지 않는다. 스켈레톤은 막대 높이가
// 아니라 같은 글자 역할의 줄 상자로 높이를 얻으므로 글자 크기 설정(작게·기본·크게)을 따라 실제 줄과 함께 움직인다.
//
// 이 파일은 글자를 갖지 않는다. 제목·보조 줄·끝 칸의 낱말은 부르는 쪽이 사전 키로 넘긴다.
// =============================================================================

/** 줄 상자의 기하. 스켈레톤·정적 변형이 같은 값을 쓴다 — 갈라지면 목록이 도착 순간 움직인다. */
const ROW_CLASS = "flex w-full min-w-0 items-center gap-3 px-4 py-2 text-left";

/** 두 층 기둥. 첫 층은 `text-body` 1lh, 둘째 층은 `text-meta` 1lh 로 고정한다. */
const STACK_CLASS = "flex min-w-0 flex-1 flex-col";
const TITLE_CLASS = "flex h-lh min-w-0 items-center gap-2 overflow-hidden text-body";
const SUBTITLE_CLASS = "block h-lh min-w-0 truncate text-meta text-ink-muted";

/** 비어 있는 자리의 중립 막대(다른 스켈레톤과 같은 면). */
const BAR_CLASS = "rounded-sm bg-surface-hover";

/**
 * 묶음 그릇은 **서는 바탕이 정한다**(README §2.14 ②).
 *
 *   pane   본문 판 위(멤버 탭·설정): `Card` 하나(반경 20 · rest 그림자 · 고대비 `card-edge`).
 *   sheet  떠 있는 표면(대화 상자) 안: 카드 그림자를 겹치지 않고 `bg-sheet` 채움 + `rounded-lg`(프로필 #5780 의 묶음과 같다).
 */
type ListGroupSurface = "pane" | "sheet";

export function ListGroup({
  label,
  count,
  children,
  surface = "pane",
  testId,
  className,
  ...rest
}: Omit<HTMLAttributes<HTMLElement>, "children" | "className"> & {
  /** 묶음 머리글. 문장형 평문이다(대문자 라벨·번호 머리 금지, SKILL §8). */
  label: ReactNode;
  /** 머리글 옆 수(선택). 숫자 칸이라 `data-numeric`. */
  count?: ReactNode;
  /** `ListRow`·`StaticListRow`·`ListRowSkeleton` 들. */
  children: ReactNode;
  surface?: ListGroupSurface;
  testId?: string;
  className?: string;
}) {
  const headingId = useId();
  const rows = <ul className="flex flex-col divide-y divide-line">{children}</ul>;
  return (
    <section
      aria-labelledby={headingId}
      data-testid={testId}
      className={cn("flex min-w-0 flex-col gap-2", className)}
      {...rest}
    >
      <h2
        id={headingId}
        className="flex min-w-0 items-baseline gap-2 px-4 text-meta font-semibold text-ink-muted"
      >
        <span className="min-w-0 truncate">{label}</span>
        {count !== undefined && count !== null ? (
          <>
            {" "}
            <span className="shrink-0 font-normal" data-numeric>
              {count}
            </span>
          </>
        ) : null}
      </h2>
      {/* 그릇 하나가 묶음이다(「Card only when elevation means grouping」, SKILL §8). 줄은 그 안의 평평한
          띠이고, 가리킴은 줄 안쪽의 둥근 면(`row-wash`, #8127)이다(스케일 눌림 없음). 첫 줄 위 모서리와
          마지막 줄 아래 모서리는 `tokens.css` 의 `[data-list-surface]` 규칙이 그릇 안쪽 반경에 맞춰 인셋
          초점 고리가 둥근 모서리에서 끊기지 않게 잇는다(README §2.14 ②, #6486). */}
      {surface === "pane" ? (
        <Card className="overflow-hidden" data-list-surface="pane">
          {rows}
        </Card>
      ) : (
        <div className="overflow-hidden rounded-lg bg-sheet" data-list-surface="sheet">
          {rows}
        </div>
      )}
    </section>
  );
}

interface ListRowSlots {
  /** 앞 칸: 아바타(32) 하나. 접속 점은 아바타 상자 안에 앉아 줄 높이를 바꾸지 않는다. */
  leading: ReactNode;
  /** 첫 층: 이름과 그 곁의 짧은 표식(「나」·상태 칩·이모지). 이름 칸이 줄어든다. */
  title: ReactNode;
  /** 둘째 층: 보조 한 줄(「@핸들 · 이메일」 등). 늘 한 줄 높이(`h-lh`)이고 넘치면 말줄임이다. 고르는 목록처럼 보조 줄이 **아예 없는** 목록만 넘기지 않는다(한 층). */
  subtitle?: ReactNode;
  /** 끝 칸: 역할 칩·생존 칩·행동 단추. 이름보다 먼저 줄지 않는다. */
  trailing?: ReactNode;
  /** 줄 **아래**, 같은 `li` 안에 서는 한 줄(그 줄에만 딸린 실패 문장·보조기술 요약 등). */
  after?: ReactNode;
}

function ListRowContent({
  leading,
  title,
  subtitle,
  trailing,
  stackClassName,
  stackAriaHidden,
  srSummary,
}: Omit<ListRowSlots, "after"> & {
  stackClassName?: string;
  stackAriaHidden?: boolean;
  srSummary?: string;
}) {
  return (
    <>
      <span className="flex shrink-0">{leading}</span>
      <span
        className={cn(STACK_CLASS, stackClassName)}
        aria-hidden={stackAriaHidden || undefined}
      >
        <span className={TITLE_CLASS}>{title}</span>
        {subtitle !== undefined ? <span className={SUBTITLE_CLASS}>{subtitle}</span> : null}
      </span>
      {srSummary ? <span className="sr-only">{srSummary}</span> : null}
      {trailing ? (
        <span className="flex shrink-0 items-center gap-2">{trailing}</span>
      ) : null}
    </>
  );
}

type ListRowProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> &
  ListRowSlots & {
    /** 바깥 `li` 의 시험 id(줄 단추에는 `data-testid` 를 그대로 넘긴다). */
    itemTestId?: string;
  };

export const ListRow = forwardRef<HTMLButtonElement, ListRowProps>(
  function ListRow(
    { leading, title, subtitle, trailing, after, itemTestId, className, type, ...rest },
    ref
  ) {
    return (
      <li className="flex min-w-0 flex-col" data-testid={itemTestId}>
        <button
          ref={ref}
          type={type ?? "button"}
          className={cn(
            ROW_CLASS,
            "row-wash focus-visible:focus-ring",
            className
          )}
          {...rest}
        >
          <ListRowContent
            leading={leading}
            title={title}
            subtitle={subtitle}
            trailing={trailing}
          />
        </button>
        {after}
      </li>
    );
  }
);

type StaticListRowProps = Omit<LiHTMLAttributes<HTMLLIElement>, "title"> &
  ListRowSlots & {
    /** 두 층 글자 기둥에 붙는 보조 클래스(예: `@container`). */
    stackClassName?: string;
    /** 보이는 두 층을 보조기술에서 숨기고 `srSummary`(`sr-only`)로 대신 읽힐 때. */
    stackAriaHidden?: boolean;
    /** 보조기술 요약 문장(`sr-only`). 끝 칸 단추(`trailing`)보다 먼저 읽히도록 그 앞에 놓는다. */
    srSummary?: string;
    /** 안쪽 줄 상자(`ROW_CLASS`)의 보조 클래스. */
    rowClassName?: string;
  };

/**
 * 정적 목록 줄(#5800). 줄 전체가 단추가 아니라 끝 칸에 따로 단추(⋯ 메뉴·추가 단추 등)가 서는 목록
 * (채널 멤버 패널·채널 멤버 추가 창)이 `ListRow` 와 같은 기하·두 층을 나눠 쓴다.
 */
export const StaticListRow = forwardRef<HTMLLIElement, StaticListRowProps>(
  function StaticListRow(
    {
      leading,
      title,
      subtitle,
      trailing,
      after,
      stackClassName,
      stackAriaHidden,
      srSummary,
      rowClassName,
      className,
      ...rest
    },
    ref
  ) {
    return (
      <li
        ref={ref}
        className={cn("flex min-w-0 flex-col", className)}
        data-list-row-variant="static"
        {...rest}
      >
        <div className={cn(ROW_CLASS, rowClassName)}>
          <ListRowContent
            leading={leading}
            title={title}
            subtitle={subtitle}
            trailing={trailing}
            stackClassName={stackClassName}
            stackAriaHidden={stackAriaHidden}
            srSummary={srSummary}
          />
        </div>
        {after}
      </li>
    );
  }
);

/**
 * 도착 전의 줄. 막대는 `inline-block` 이라 감싼 블록의 줄 상자(`h-lh text-body` 22 · `h-lh text-meta` 18,
 * 기본 글자 크기)가 높이를 정한다 — 실제 줄의 두 층과 같은 상자다. 아바타 자리는 실제 아바타와 같은 32 원이다.
 */
export function ListRowSkeleton({ testId }: { testId?: string }) {
  return (
    <li className="flex min-w-0 flex-col" aria-hidden="true" data-testid={testId}>
      <span className={ROW_CLASS}>
        <span className={cn(BAR_CLASS, "block size-8 shrink-0 rounded-full")} />
        <span className={STACK_CLASS}>
          <span className="block h-lh text-body">
            <span className={cn(BAR_CLASS, "inline-block h-3 w-action-sm max-w-full align-middle")} />
          </span>
          <span className="block h-lh text-meta">
            <span className={cn(BAR_CLASS, "inline-block h-2 w-pane-sm max-w-full align-middle")} />
          </span>
        </span>
      </span>
    </li>
  );
}
