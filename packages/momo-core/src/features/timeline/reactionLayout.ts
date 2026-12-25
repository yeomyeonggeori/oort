// ADR-0189 증보 8, R-1. 면 폭은 25·33·41이고 양쪽 틈 2씩을 더해도 이웃과 2가 남는다.
const rim = 2;
const gap = 2;
/** 얼굴 면의 높이. 바깥 틈까지 24다. */
const faceHeight = 20;

export function reactionPillMetrics(count: number) {
  const faceWidth = count < 2 ? 25 : count < 10 ? 33 : 41;
  return { showCount: count >= 2, faceWidth, width: faceWidth + 2 * rim, hitWidth: faceWidth + 6 };
}

type Pill = { kind: "reaction" | "more" | "collapse"; width: number };
type Row = { pills: Pill[]; width: number };

function append(row: Row, pill: Pill) {
  row.width += (row.pills.length ? gap : 0) + pill.width;
  row.pills.push(pill);
}

/**
 * 틈을 포함한 좌표다. 원점은 말풍선(이모지만 있으면 이모지)의 왼쪽 아래다.
 * 반응은 입력 순서로 놓고 맨 끝에만 펼침/접기 단추를 둔다.
 * 빈 목록의 nextGap은 0이며 평소 글 간격은 호출 쪽에서 정한다.
 */
export function reactionLayout({
  bubbleWidth, faceWidths, mine, screen, expanded, emojiOnly = false, scale = 1, controlFaceWidth = 31 * scale,
}: {
  bubbleWidth: number;
  faceWidths: readonly number[];
  mine: boolean;
  screen: "phone" | "desktop";
  expanded: boolean;
  emojiOnly?: boolean;
  /** R-7 더 보기 면 폭은 기본 31이다. 접기 등 실제 면 폭을 재서 넘길 수 있다. */
  controlFaceWidth?: number;
  /** 큰 글자(폰의 접근성 글자)에서 면이 자란 배수. `faceWidths`와 넘겨주는 `controlFaceWidth`는 이미 곱한 값이다. */
  scale?: number;
}) {
  const height = faceHeight * scale + 2 * rim;
  const rowStep = height + 4;
  const inset = emojiOnly ? 0 : mine ? 8 : 5;
  const controlWidth = controlFaceWidth + 2 * rim;
  // R-7. 좁아도 첫 셋과 더 보기 자리를 확보한 뒤 R-6으로 정렬한다.
  const first = faceWidths.slice(0, 3).map(w => w + 2 * rim);
  if (faceWidths.length > 3) first.push(controlWidth);
  const minimum = first.reduce((sum, w, i) => sum + w + (i ? gap : 0), 0);
  const available = Math.max(bubbleWidth - 2 * inset, minimum);
  const limit = expanded ? Infinity : screen === "phone" ? 1 : 3;
  const rows: Row[] = [];
  let hiddenCount = 0;

  const total = faceWidths.length;
  const slots = expanded && total ? total + 1 : total;
  for (let i = 0; i < slots; i++) {
    const width = i === total ? controlWidth : faceWidths[i] + 2 * rim;
    let row = rows.at(-1);
    if (!row || row.width + gap + width > available) {
      if (row && rows.length === limit) {
        hiddenCount = total - i;
        while (row.pills.length && row.width + gap + controlWidth > available) {
          const last = row.pills.pop()!;
          row.width -= last.width + (row.pills.length ? gap : 0);
          hiddenCount++;
        }
        append(row, { kind: "more", width: controlWidth });
        break;
      }
      row = { pills: [], width: 0 };
      rows.push(row);
    }
    append(row, { kind: i === total ? "collapse" : "reaction", width });
  }

  // fitRx는 여러 줄일 때 알약이 차지한 폭 대신 줄바꿈 상자의 폭으로 판정한다.
  const layoutWidth = rows.length > 1 ? available : rows[0]?.width ?? 0;
  const overflow = layoutWidth > bubbleWidth;
  const useInset = layoutWidth + 24 <= bubbleWidth;
  const offset = overflow ? 0 : useInset ? inset : (bubbleWidth - layoutWidth) / 2;
  // 이모지는 면이 2만큼 겹치므로 바깥 틈까지 더한다.
  const overlap = emojiOnly ? 2 + rim : 8;
  return {
    rows: rows.map(({ pills, width }, i) => {
      let left = mine ? bubbleWidth - offset - width : offset;
      if (emojiOnly && !overflow) left = (bubbleWidth - width) / 2;
      return {
        width, y: i * rowStep - overlap,
        pills: pills.map(pill => {
          const x = left;
          left += pill.width + gap;
          return { ...pill, x, hitWidth: pill.width + gap };
        }),
      };
    }),
    hiddenCount,
    metadataLift: overflow ? 10 : 0,
    nextGap: rows.length ? (rows.length - 1) * rowStep + height - overlap + 14 : 0,
  };
}
