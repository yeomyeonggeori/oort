import { useEffect, useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import { assertGuideLine, type ComettoExpression } from "@momo/core/features/onboarding/guide";
import { OortMark } from "@/design/brand/OortMark";
import { OortWord } from "@/design/brand/OortWord";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { ComettoPerch } from "./ComettoPerch";
import { useComposingEnterGuard } from "./composingEnter";
import "./entryScene.css";

// Reading this as: the first screen of oort on web+Tauri, density 3/10, motion 3/10.

/**
 * 장면의 하늘 (#8126, owner 확정 「별먼지 고리」). 첫 장은 늘 그라데이션 하나다. 고리와 움직이는 별 · 먼지 · 위성은 화면이 뜬 뒤에
 * `skyStage`가 놓는다. 받지 못하면 그라데이션이 남는다. 장식이라 알릴 일이 아니다.
 */
export function EntrySky() {
  const sky = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = sky.current;
    if (!host || typeof matchMedia === "undefined" || typeof IntersectionObserver === "undefined" || typeof ResizeObserver === "undefined") return;
    const run = new AbortController();
    void import("./skyStage").then(({ startSky }) => startSky(host, run.signal), () => undefined);
    return () => run.abort();
  }, []);
  return <div ref={sky} className="entry-sky" />;
}

/** 장면: 하늘 · 큰 oort 글자 · 걸터앉은 코메토 · 입력이 놓이는 둥근 면. 뜻이 있는 글은 여기에 없다. */
function EntryArt({ expression }: { expression: ComettoExpression }) {
  return (
    <div className="entry-art" aria-hidden="true">
      <EntrySky />
      <OortWord className="entry-word" />
      <ComettoPerch expression={expression} />
      <div className="entry-side" />
    </div>
  );
}

/**
 * 로그인 전 화면의 틀 (#8155, owner 확정 「나」). 한쪽은 장면, 한쪽은 상자 없이 바탕에 바로 놓인 입력이다. 첫 화면 ·
 * 로그인 · 초대 · 비밀번호 찾기 · 처음 설치가 모두 이 틀 안에서 바뀌므로 걸음이 바뀌어도 장면은 그대로 있고 표정만
 * 바뀐다. 639px 아래에서는 장면이 위, 입력이 아래다. 머리 줄(`top`)은 부르는 쪽이 채운다.
 */
export function EntryScene({
  expression,
  screen,
  top,
  children,
}: {
  expression: ComettoExpression;
  /** 지금 걸음의 이름. 바뀌면 새 제목부터 보이게 맨 위로 올린다. */
  screen?: string;
  top?: ReactNode;
  children: ReactNode;
}) {
  const composingEnter = useComposingEnterGuard();
  // 미는 상자는 폭이 정한다: 넓으면 입력 칸, 640 아래는 장면 전체다(entryScene.css). 걸음이 자식이라 여기서 먼저 올리고,
  // 부르는 쪽의 초점이 그다음에 자기 칸을 보이게 한다.
  const sceneRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    for (const box of [sceneRef.current, bodyRef.current]) if (box) box.scrollTop = 0;
  }, [screen]);
  return (
    <div ref={sceneRef} className="onboarding-frame entry-scene text-ink" data-testid="onboarding-frame">
      <EntryArt expression={expression} />
      {top}
      <div ref={bodyRef} className="entry-body" {...composingEnter}>
        <div className="entry-stage">{children}</div>
      </div>
    </div>
  );
}

/** 고리 로고와 oort 글자. 고리의 위성만 귤빛이다(앱 아이콘과 같은 색 짝). */
function EntryLockup() {
  const formatMessage = useFormatMessage();
  return (
    <p className="entry-lockup" data-testid="onboarding-wordmark">
      <OortMark optical="display" className="entry-lockup-mark" satelliteClassName="entry-lockup-satellite" />
      <OortWord className="entry-lockup-word" />
      <span className="sr-only">{formatMessage("auth.entry.brand")}</span>
    </p>
  );
}

/**
 * 화면의 문장. `ComettoGuide`와 같은 약속을 지킨다: 빈 문장이면 던지고, 문장 자리는 `aria-live="polite"` +
 * `aria-atomic`이라 상태가 바뀌면 문장 전체가 한 번 읽힌다. 얼굴은 장면에 하나뿐이라 여기서 그리지 않는다.
 */
export function EntryGuide({
  expression,
  line,
  detail,
  lineRef,
  lineTestId = "cometto-guide-line",
}: {
  expression: ComettoExpression;
  line: string;
  detail?: string;
  /** 화면이 바뀔 때 초점이 내려앉을 자리. */
  lineRef?: Ref<HTMLHeadingElement>;
  lineTestId?: string;
}) {
  const text = assertGuideLine(line);
  return (
    <div className="entry-guide" data-expression={expression} data-testid="cometto-guide">
      <EntryLockup />
      <div aria-live="polite" aria-atomic="true" className="flex flex-col gap-2" data-testid="cometto-guide-bubble">
        <h1
          ref={lineRef}
          tabIndex={lineRef ? -1 : undefined}
          className={cn("entry-title", lineRef && "rounded-sm focus-visible:focus-ring")}
          data-testid={lineTestId}
        >
          {text}
        </h1>
        {detail && (
          <p className="break-keep text-body text-ink-muted" data-testid="cometto-guide-detail">
            {detail}
          </p>
        )}
      </div>
    </div>
  );
}
