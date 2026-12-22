import { ComettoPicture } from "./ComettoPicture";

/**
 * 작은 로고 자리의 코메토 얼굴 (#2732, 새 그림 #8179): 사이드바 머리(34)와 첫 로딩의 로더 가운데(62).
 * 둥근 칸 안을 채우고, 칸의 모양과 바탕은 부르는 쪽이 정한다. 상태가 없어서 늘 같은 얼굴이다.
 */
export function ComettoMark({ className, title }: { className?: string; title?: string }) {
  return <ComettoPicture px={34} title={title} className={className} />;
}
