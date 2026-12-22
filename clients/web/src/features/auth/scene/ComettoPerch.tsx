import type { ComettoExpression } from "@momo/core/features/onboarding/guide";
import perch from "@/assets/brand/entry/cometto-perch.webp";

/**
 * 큰 oort 글자에 걸터앉은 코메토 (#8155). 앱 안의 코메토 부품과 따로 선다: 이 자세는 여기에만 있고, 몸 한 장 위에
 * 눈만 바꿔 얹는다(`cometto-perch-eyes.webp`, 표정 여섯이 한 줄). 앉은 자리는 움직이지 않고 숨 · 눈 깜빡임 ·
 * 꼬리 빛만 산다. 그림은 장식이고 상태는 옆의 문장이 말한다.
 */
export function ComettoPerch({ expression }: { expression: ComettoExpression }) {
  return (
    <div className="entry-cometto" data-expression={expression} data-testid="cometto-face" data-size="scene">
      <div className="entry-cometto-body">
        <img src={perch} alt="" draggable={false} />
        <span className="entry-cometto-spark" />
        <span className="entry-cometto-spark" />
        <span className="entry-cometto-spark" />
        <span className="entry-cometto-gaze">
          {/* 표정이 바뀌면 새 눈이 나타난다: 같은 자리에서 다시 마운트해 나타남을 한 번 돌린다. */}
          <span key={expression} className="entry-cometto-eyes" />
        </span>
      </div>
    </div>
  );
}
