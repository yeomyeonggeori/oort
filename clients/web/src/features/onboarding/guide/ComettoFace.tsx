import { useRef, useState } from "react";
import type { ComettoExpression } from "@momo/core/features/onboarding/guide";
import {
  COMETTO_BASE,
  COMETTO_DUST,
  COMETTO_DUST_STILL,
  COMETTO_EYES,
  COMETTO_GLOW,
  comettoCut,
} from "@/design/brand/comettoArt";
import { useComettoMotion } from "@/design/brand/useComettoMotion";
import { useComettoScheme } from "@/design/brand/comettoScheme";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";

export type ComettoGuideSize = "head" | "hero";

/**
 * 머리 · 히어로 말고도 코메토가 칸 없이 혼자 서는 자리들. 그림(온몸 · 가슴 위)은 이름이 아니라 이 크기가 정한다.
 * 실제 치수는 `cometto.css` · `tokens.css`에 있고, 둘이 갈라지면 `cometto.test.tsx`가 붉다.
 */
export const COMETTO_FACE_PX = {
  /** 첫 화면 · 완료. 좁은 창에서는 200이다. */
  hero: 280,
  /** 코메토와의 빈 대화. */
  empty: 130,
  /** 들어온 뒤 온보딩의 환영 장. */
  step: 96,
  /** 말풍선 곁의 머리. */
  head: 72,
  /** 첫 대화 띠. */
  band: 52,
  /** 폰 연결 카드의 접힌 줄. */
  "band-small": 32,
} as const;

export type ComettoFaceSize = keyof typeof COMETTO_FACE_PX;

type FaceState = {
  shown: ComettoExpression;
  /** 크로스페이드 동안 사라지는 앞 표정. 없으면 null. */
  leaving: ComettoExpression | null;
  /** 이 마운트에서 표정이 한 번이라도 바뀌었나(첫 그림은 페이드하지 않는다). */
  changed: boolean;
};

/**
 * 살아 있는 코메토 (ADR-0193 D11, 새 그림과 움직임 #8179). 상태가 있는 자리에 선다.
 *
 * - 몸은 한 장이고 표정은 그 위의 눈 층이다. 표정이 바뀌면 눈만 제자리에서 120ms로 바뀐다.
 * - 발은 움직이지 않는다. 온몸은 숨 · 꼬리 빛 · 알갱이가 돌고 30초 뒤에는 눈만 움직인다. 그보다 작은 자리는
 *   처음부터 눈만 움직인다. 화면 밖과 다른 탭에서는 멈춘다(`useComettoMotion`).
 * - 움직임 줄이기에서는 도는 층을 아예 그리지 않고 멈춘 알갱이 한 장을 얹는다. 앞 표정 겹도 만들지 않는다: 겹을
 *   남겨 두고 animationend를 기다리면, 애니메이션이 없는 환경에서 두 눈이 겹친 채 남는다.
 *
 * 그림은 장식이다(`alt=""`, 상자 `aria-hidden`). 상태는 곁의 문장이 말한다.
 */
export function ComettoFace({
  expression,
  size = "head",
}: {
  expression: ComettoExpression;
  size?: ComettoFaceSize;
}) {
  const reduced = usePrefersReducedMotion();
  const scheme = useComettoScheme();
  const box = useRef<HTMLSpanElement>(null);
  const gaze = useRef<HTMLSpanElement>(null);
  const [face, setFace] = useState<FaceState>({ shown: expression, leaving: null, changed: false });

  if (face.shown !== expression) {
    setFace({ shown: expression, leaving: reduced ? null : face.shown, changed: !reduced });
  }

  const cut = comettoCut(COMETTO_FACE_PX[size], false);
  // 칸 없이 서는 자리에 25보다 작은 것은 없다. 생기면 얼굴이 아니라 알갱이 없는 가슴 위다.
  const figure = cut === "face" ? "bust-plain" : cut;
  const full = figure === "full";
  const { stillReady } = useComettoMotion({ box, gaze, full, reduced, expression: face.shown });

  return (
    <span
      ref={box}
      className="cometto-face"
      data-size={size}
      data-cut={figure}
      data-expression={face.shown}
      data-testid="cometto-face"
      aria-hidden="true"
      // 눈이 바뀌는 끝 신호는 이 상자의 것이다. 접히는 띠 같은 바깥이 제 것으로 읽지 않게 막는다.
      onAnimationEnd={(event) => event.stopPropagation()}
    >
      <span className="cometto-body">
        <img className="cometto-base" src={COMETTO_BASE[scheme][figure]} alt="" draggable={false} data-testid="cometto-face-body" />
        {full && !reduced && (
          <span className="cometto-live" data-testid="cometto-face-live">
            {COMETTO_GLOW.map((src, index) => (
              <img key={src} className="cometto-glow" data-layer={index + 1} src={src} alt="" draggable={false} />
            ))}
            {COMETTO_DUST.map((src, index) => (
              <img key={src} className="cometto-dust" data-layer={index + 1} src={src} alt="" draggable={false} />
            ))}
          </span>
        )}
        {full && (reduced || stillReady) && (
          <img className="cometto-dust-still" src={COMETTO_DUST_STILL} alt="" draggable={false} data-testid="cometto-face-still" />
        )}
        <span ref={gaze} className="cometto-gaze">
          {face.leaving !== null && (
            <img
              key={`leaving-${face.leaving}`}
              className="cometto-face-layer"
              data-eyes={face.leaving}
              data-phase="leaving"
              data-testid="cometto-face-leaving"
              src={COMETTO_EYES[face.leaving]}
              alt=""
              draggable={false}
              onAnimationEnd={() => setFace((prev) => ({ ...prev, leaving: null }))}
            />
          )}
          <img
            key={face.shown}
            className="cometto-face-layer"
            data-eyes={face.shown}
            data-phase={face.changed ? "entering" : "rest"}
            data-testid="cometto-face-current"
            src={COMETTO_EYES[face.shown]}
            alt=""
            draggable={false}
          />
        </span>
      </span>
    </span>
  );
}
