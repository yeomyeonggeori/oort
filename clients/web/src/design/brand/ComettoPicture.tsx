import { COMETTO_STILL, comettoCut } from "./comettoArt";
import { useComettoScheme } from "./comettoScheme";

/**
 * 멈춘 코메토 한 장 (#8179). 칸(둥근 사각 · 원)의 안쪽을 채우는 자리에 쓴다: 아바타 · 프로필 · 로고.
 * 칸의 크기 · 모양 · 바탕은 부르는 쪽의 것이고, 그 칸의 한 변(px)만 넘기면 그림은 크기 규칙이 고른다
 * (64 아래는 얼굴, 64부터 가슴 위). 움직임과 표정이 있는 자리는 `ComettoFace`다.
 */
export function ComettoPicture({
  px,
  title,
  className = "size-full object-contain",
  onError,
  testId,
}: {
  /** 그림이 서는 칸의 실제 한 변(px). */
  px: number;
  /** 옆에 이름 글자가 없는 자리에서만 준다. 없으면 장식이다. */
  title?: string;
  className?: string;
  onError?: () => void;
  testId?: string;
}) {
  const scheme = useComettoScheme();
  const still = comettoCut(px, true) === "face" ? "face" : "bust";
  return (
    <img
      src={COMETTO_STILL[scheme][still]}
      alt={title ?? ""}
      aria-hidden={title ? undefined : "true"}
      draggable={false}
      className={className}
      data-cometto-cut={still}
      data-testid={testId}
      onError={onError}
    />
  );
}
