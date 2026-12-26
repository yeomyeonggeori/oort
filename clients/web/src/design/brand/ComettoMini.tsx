import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { cn } from "@/design/lib/cn";

// =============================================================================
// 줄 안의 한 색 코메토 (#8097, 확정 시안 logo-motion B 「작은 자리」). 무엇을 불러오거나 다시 붙는 자리에서 좌우로 구르듯 기운다.
// icon-system-exception(ADR-0172): Lucide에 없는 oort의 캐릭터 얼굴이라 로컬 SVG로 남긴다. 기능 아이콘으로 쓰지 않는다.
//
// 쓰는 곳은 닫힌 목록이다(ADR-0179 증보): 연결 표시(`ConnectionMark`)와, 첫 로딩의 큰 그림을 못 받았을 때의 대신. **단추 안의 「하는 중」과
// 사진 · 동영상 위의 표시에는 쓰지 않는다** — 거기서 일하는 것은 코메토가 아니라 그 단추와 그 파일이다.
//
// 연결이 끊긴 순간에 서는 표시라 그림을 받으러 가지 않는다: 윤곽이 이 파일에 있고 움직임은 CSS(`styles/cometto.css`)가 한다.
// 두건과 눈은 곁의 글자색 하나이고, 신호색은 움직이는 방울에만 쓴다. 장식이라 이름은 곁의 문장이 진다.
//
//   full     좌우로 기운다
//   reduced  멈춘 얼굴이 옅어졌다 돌아온다(움직임 줄이기)
//   still    눈을 감고 서 있다: 지금 하는 일이 없다(오프라인 · 다시 시도 실패)
// =============================================================================

/** 두건. 메뉴 막대의 얼굴(docs/brand/cometto/app-icon/menubar.svg)의 첫 선을 짧게 적은 것이다. `ComettoMini.test` 가 원본과 견준다. */
export const COMETTO_HOOD =
  "M17.1 2.6c-.5 0-1 .1-1.4 .3-.4 .1-.9 .3-1.3 .5-.4 .2-.8 .5-1.2 .6-.5 .2-.9 .4-1.4 .5-.4 .1-.9 .2-1.3 .4-.5 .1-.9 .2-1.3 .4-.5 .2-.9 .4-1.3 .6-.5 .2-.9 .4-1.2 .7-.4 .2-.8 .5-1.2 .8-.3 .3-.6 .7-.9 1-.3 .4-.6 .8-.9 1.2-.2 .4-.4 .8-.6 1.2-.2 .4-.4 .9-.5 1.3-.1 .5-.2 .9-.3 1.4 0 .4 0 .9 0 1.4 0 .4 .1 .9 .2 1.4 .1 .4 .3 .9 .5 1.3 .2 .4 .4 .8 .7 1.2 .3 .4 .6 .7 .9 1.1 .4 .3 .7 .6 1.1 .8 .4 .3 .8 .5 1.3 .6 .4 .1 .9 .1 1.4 .1 .4 .1 .9 0 1.4 0 .4 0 .9 0 1.4 0 .4 0 .9 0 1.4 0 .4 0 .9 .1 1.4 0 .4 0 .9-.2 1.3-.3 .5-.2 .9-.4 1.3-.6 .4-.2 .8-.5 1.2-.8 .3-.3 .7-.6 1-.9 .3-.4 .6-.8 .8-1.2 .2-.4 .4-.8 .6-1.2 .2-.5 .3-.9 .4-1.4 0-.4 .1-.9 .1-1.4 0-.4 0-.9 0-1.4-.1-.4-.3-.9-.4-1.3-.2-.5-.4-.9-.6-1.3-.2-.4-.4-.9-.6-1.3-.2-.4-.5-.8-.6-1.2-.1-.5-.3-1-.2-1.4 .1-.4 .5-.8 .7-1.1 .2-.4 .7-.8 .6-1.1-.1-.3-.7-.6-1.1-.8-.5-.1-1-.2-1.4-.1ZM3.9 14.8A5.49 5.49 0 1 0 14.86 14.84A5.49 5.49 0 1 0 3.89 14.84Z";

export function ComettoMini({
  still = false,
  inline = false,
  className,
}: {
  still?: boolean;
  /**
   * 문장 한 줄 옆에 서는 자리(띠의 아이콘). 24 얼굴이 22 줄보다 커서, 위아래로 `loader-bleed`(2px)를 물려 줄 높이를 그대로 두고 가운데를 맞춘다.
   */
  inline?: boolean;
  /** 크기. 기본은 `size-6`(24px). */
  className?: string;
}) {
  const reduced = usePrefersReducedMotion();
  return (
    <span
      aria-hidden="true"
      data-cometto-mini=""
      data-motion={still ? "still" : reduced ? "reduced" : "full"}
      className={cn("cometto-mini size-6", inline && "-my-loader-bleed", className)}
    >
      <span className="cometto-mini-lift">
        <span className="cometto-mini-body">
          <svg viewBox="0 0 24 24" className="cometto-mini-face">
            <path fillRule="evenodd" d={COMETTO_HOOD} />
            <ellipse cx="6.255" cy="16.2" rx=".95" ry={still ? 0.2 : 1.42} />
            <ellipse cx="11.71" cy="16.2" rx="1.35" ry={still ? 0.2 : 1.45} />
          </svg>
          <span className="cometto-mini-ball" />
        </span>
      </span>
    </span>
  );
}
