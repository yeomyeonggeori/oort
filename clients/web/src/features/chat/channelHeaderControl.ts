import { cn } from "@/design/lib/cn";

/**
 * 채널 헤더 우측 라운드 사각 컨트롤 (#1865).
 *
 * 새벽하늘(DS2-1 #2713): 시안 A 헤더 `.a-ibtn` — 34px(`size-icon-button`), 반경 10
 * (`rounded-md`), `--ink-muted`. 숫자가 붙으면 `wide`.
 *
 * #4591(owner 2026-10-26, Buzz 캡처): 단추마다 **아주 연한 선**(`--line`)으로 구분한 둥근 사각이다. 이전의
 * 「테두리 없음, hover 때만 채움」(ADR-0189 D6)을 머리 단추에 한해 바꾼 것이다. 이 선은 **구분**이지
 * 어포던스가 아니다: 컨트롤이라는 말은 아이콘과 hover 채움이 하고(`#1210 D1`은 컨트롤 경계를 3:1 `--line-strong`으로
 * 요구한다), 선은 단추들이 서로 그리고 머리와 나뉘어 읽히게만 한다. 대비를 높이는 사용자(`prefers-contrast: more`)에게는
 * 3:1 선이 돌아온다. 텍스트 입력 그릇의 3:1 테두리 규칙은 그대로다.
 *
 * #6680(QA 시안 12-09 Q4 + 12-10 「한 그릇에 담기」): 대화 머리 오른쪽의 돋보기 · 멤버 수 · 허들은
 * **한 그릇**(`CHANNEL_HEADER_GROUP_CLASS`, `border-line` 1px + `rounded-md`) 안에 담고, ⋮는 그릇 밖 오른쪽에 선다.
 * 그릇 안 단추(`grouped: true`)는 자체 테두리를 빼고 안쪽 높이 `h-control`(32px)로 맞춰 그릇 바깥 높이(34px)가
 * 바깥 ⋮ 단추(34px)와 1px 오차 없이 나란히 선다.
 *
 * #8126(B, owner 2026-12-24): 넓은 창의 **대화 · 스레드 머리 안에서는** 그릇과 혼자 선 단추가 떠 있는 맑은 유리 알약(높이 40)이다. 그 옷은
 * 여기가 아니라 머리(`tokens.css` `channel-head`)가 이름표 셋(`head-group` · `head-control` · `head-grouped`)으로 입힌다: 같은 단추를 쓰는
 * 업무 화면과 폰 폭은 아래 모양 그대로다.
 *
 * 상태는 전부 토큰이다.
 *   · 쉼        단독 `border-line` + 투명 면, 그릇 안 테두리 없음 + 투명 면, `text-ink-muted`
 *   · hover     `bg-surface-hover`
 *   · 눌림      `active:bg-surface-pressed` + `.press`(scale)
 *   · 열림      `data-[state=open]`(메뉴·팝오버가 열려 있는 동안) hover 채움 + `text-ink`
 *   · 켜짐      `pressed`: 고른 면(`bg-accent-soft`, 회색 #8107)과 잉크 글자가 구분을 맡으므로 단독 선은 투명이다(1px는 그대로 자리를 지킨다)
 *   · 초점      `focus-visible:focus-ring`
 *
 * 이 클래스를 쓰는 단추는 전부 디자인 시스템 `Tooltip`으로 감싼다(네이티브 `title` 금지).
 * 툴팁은 **아래** 방향이다: 본문 판이 `overflow: clip`이고 머리 위쪽 여백(13)이 툴팁 높이보다 낮아 위로는
 * 잘린다(`ChatShell.header.test.ts`가 모든 사용처를 잰다).
 */
/** 대화 머리 오른쪽 돋보기 · 멤버 수 · 허들을 한 번에 감싸는 가는 테두리 둥근 그릇(#6680). 툴팁이 잘리지 않게 `overflow-hidden`을 두지 않는다. */
export const CHANNEL_HEADER_GROUP_CLASS =
  "head-group flex shrink-0 items-center gap-px rounded-md border border-line contrast-more:border-line-strong";

export function channelHeaderControlClass(options?: {
  pressed?: boolean;
  wide?: boolean;
  grouped?: boolean;
}) {
  if (options?.grouped) {
    return cn(
      "head-grouped flex shrink-0 items-center justify-center rounded-md press focus-visible:focus-ring aria-disabled:cursor-default aria-disabled:active:transform-none",
      options.wide ? "h-control gap-1 px-2 text-meta" : "size-control",
      options.pressed
        ? "bg-accent-soft text-ink active:bg-surface-pressed aria-disabled:active:bg-accent-soft"
        : "text-ink-muted hover:bg-surface-hover active:bg-surface-pressed data-[state=open]:bg-surface-hover data-[state=open]:text-ink aria-disabled:hover:bg-transparent aria-disabled:active:bg-transparent"
    );
  }
  return cn(
    "head-control flex shrink-0 items-center justify-center rounded-md border press focus-visible:focus-ring aria-disabled:cursor-default aria-disabled:active:transform-none",
    options?.wide ? "h-icon-button gap-1 px-2 text-meta" : "size-icon-button",
    options?.pressed
      ? "border-transparent bg-accent-soft text-ink active:bg-surface-pressed aria-disabled:active:bg-accent-soft"
      : "border-line text-ink-muted hover:bg-surface-hover active:bg-surface-pressed contrast-more:border-line-strong data-[state=open]:bg-surface-hover data-[state=open]:text-ink aria-disabled:hover:bg-transparent aria-disabled:active:bg-transparent"
  );
}
