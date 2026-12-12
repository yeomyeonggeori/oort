import { bubbleCorners, type BubblePosition } from "../timeline/bubbleLayout";
import { imageGridColumns } from "./model";

const GAP = 2;
const MAX_VISIBLE = 6;
type Corners = ReturnType<typeof bubbleCorners>;
type Card = "video" | "file";
type Content = "text" | "photo" | "grid" | Card | "link";

function photoGrid(count: number, mine: boolean, corners: Corners, tileSizes: Record<2 | 3, number>) {
  const columns = imageGridColumns(count);
  if (columns === 1) return null;
  const size = tileSizes[columns];
  const visible = Math.min(count, MAX_VISIBLE);
  const wide = columns === 2 && visible % 2 === 1;
  const cells = visible + Number(wide);
  const lastRow = Math.floor((cells - 1) / columns);
  const tiles = Array.from({ length: visible }, (_, index) => {
    const span = wide && index === 0 ? 2 : 1;
    const cell = wide && index > 0 ? index + 1 : index;
    const row = Math.floor(cell / columns);
    // 덜 찬 마지막 줄도 보낸 쪽에 붙인다. 빈 칸은 격자 안쪽에 둥근 모서리를 만들지 않는다.
    const offset = mine && row === lastRow ? columns * (row + 1) - cells : 0;
    const column = cell % columns + offset;
    const left = column === 0;
    const right = column + span === columns;
    return {
      row, column, span, width: size * span + GAP * (span - 1), height: size,
      more: index === visible - 1 ? count - visible : 0,
      corners: {
        topLeft: row === 0 && left ? corners.topLeft : 0,
        topRight: row === 0 && right ? corners.topRight : 0,
        bottomLeft: row === lastRow && left ? corners.bottomLeft : 0,
        bottomRight: row === lastRow && right ? corners.bottomRight : 0,
      },
    };
  });
  return { columns, gap: GAP, tiles };
}

/** A-1~4. 사진 뒤 카드는 각 화면의 재생 판정과 표시 순서, 타일은 기존 화면별 크기를 받는다. */
export function attachmentLayout({
  mine, cornerPosition, photoCount, tileSizes, cards = [], hasText, hasLink, radius,
}: {
  mine: boolean;
  cornerPosition: BubblePosition;
  photoCount: number;
  tileSizes: Record<2 | 3, number>;
  cards?: readonly Card[];
  hasText?: boolean;
  hasLink?: boolean;
  radius?: number;
}) {
  const contents: Content[] = [];
  if (hasText) contents.push("text");
  if (photoCount > 0) contents.push(photoCount === 1 ? "photo" : "grid");
  contents.push(...cards);
  if (hasLink) contents.push("link");

  return contents.map((kind, index) => {
    const isBottom = index === contents.length - 1;
    const top = index > 0 || cornerPosition === "middle" || cornerPosition === "last";
    const bottom = !isBottom || cornerPosition === "middle" || cornerPosition === "first";
    const corners = bubbleCorners(mine, top, bottom, radius);
    return {
      kind, corners, gapBefore: index === 0 ? 0 : GAP,
      // 반응, 시각, 보내기 상태의 공통 기준점이다.
      isBottom,
      grid: kind === "grid" ? photoGrid(photoCount, mine, corners, tileSizes) : null,
    };
  });
}
