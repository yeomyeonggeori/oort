import { useMemo } from "react";
import { encodeQr, qrModulePath } from "@momo/core/lib/qr";

// icon-system-exception(ADR-0172): this SVG is a data matrix a camera reads, not a function glyph. Lucide `QrCode` is a
// 16px icon and cannot encode a payload.
//
// 카메라가 읽는 QR 하나(기기 연결 #1989 · 초대 #4253). 모양과 크기는 `qr-well`(tokens.css)이 정한다: 칸 하나가 4px이고, 어두운 화면에서도
// 밝은 바탕이다. 내용이 길어지면 상자가 자라고 칸은 줄지 않는다. 내용은 비밀일 수 있어서 이름(`label`)에 싣지 않는다.
export function QrCode({ payload, label, testId }: { payload: string; label: string; testId: string }) {
  const { d, viewBox } = useMemo(() => qrModulePath(encodeQr(payload).modules), [payload]);
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${viewBox} ${viewBox}`}
      className="qr-well shrink-0"
      data-qr-modules={String(viewBox)}
      data-testid={testId}
      shapeRendering="crispEdges"
    >
      <path d={d} fill="currentColor" />
    </svg>
  );
}
