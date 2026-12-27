import { Skeleton } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useHoldBootWait } from "./bootWait";

// =============================================================================
// 세션을 되살리는 동안의 화면 (새로고침·앱 재시작 직후, 첫 로딩).
//
// 뼈대는 그대로다: 높이를 지키는 막대. 곧 나타날 셸이 이 자리를 차지하므로 셸이 뜰 때 아무것도 튀지 않는다. 그 위에 기다리는 코메토가 선다
// (owner 2026-10-16 #3961, 2026-12-25 #8097 「굴러와요」). 그림은 이 화면이 그리지 않는다: 이 화면은 두 번 따로 서고 앱이 서는 순간
// 내려가므로, 앱 바깥의 층(`WaitLayer`)이 이어 그리고 0.3초 동안 물러난다. 여기는 기다리기 시작했다고 알리기만 한다.
//
// 화면을 읽어 주는 기능에는 상태 한 줄이다. 느리거나 끊기면 그 층의 한 줄이 이어서 말한다.
// =============================================================================

export function RestoringScreen() {
  useHoldBootWait();
  const formatMessage = useFormatMessage();
  return (
    <div data-testid="session-restoring">
      <Skeleton ready={false} rows={4} className="p-6" />
      <div role="status" className="sr-only">
        {formatMessage("common.state.loading")}
      </div>
    </div>
  );
}
