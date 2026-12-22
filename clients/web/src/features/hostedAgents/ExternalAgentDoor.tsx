import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { useSession } from "@/app/session";
import type { DialogFocusTarget } from "@/design/ui/dialog";
import { useChannels } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { uuidEq } from "@momo/core/lib/api";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import type { externalAgentEntry } from "@momo/core/features/hostedAgents/entry";
import { hostedOauthAvailableQuery } from "./hostedCredentialScope";
import { lazyDialog } from "@/features/common/lazyDialog";

const OauthConnectDialog = lazyDialog(() => import("./OauthConnectDialog").then((m) => m.OauthConnectDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

// =============================================================================
// 바깥 에이전트 걸음 창(2판 X-1 ~ X-5)을 어디서든 여는 문 하나 (ADR-0162 증보 14 EN1 · EN3, 시안 E-1a2 · E-7a).
//
// 입구(멤버 추가 창 · 멘션 · 새 대화 · 명령 · 코메토 카드)는 코어 `externalAgentEntry`가 「열림」이라고 답한 결과만
// 넘긴다. 그래서 게스트 · 잠김 · 폰의 갈래는 이 문에 닿지 않는다. 창은 지금 화면 위에 뜨고 길을 바꾸지 않으므로
// 닫으면 연 자리로 초점이 돌아가고, 뒤의 입력 칸은 내려가지 않아 쓰던 글이 그대로다. 걸음 · 모양은 설정 화면에서
// 여는 창과 같고, 더해지는 것은 첫 장 아래 왼쪽의 「끝나면 …로 이어져요」 한 줄뿐이다.
// =============================================================================

export type ExternalAgentDoorEntry = Extract<ReturnType<typeof externalAgentEntry>, { kind: "open" }>;

export interface ExternalAgentDoorRequest {
  entry: ExternalAgentDoorEntry;
  /** 닫은 뒤 초점이 돌아갈 자리(입력 칸 등). 문을 연 줄이 함께 내려가는 고르개라면 그 줄 대신 이 자리를 넘긴다. */
  opener?: DialogFocusTarget | null;
}

const OpenDoorContext = createContext<((request: ExternalAgentDoorRequest) => void) | null>(null);

/** 문을 여는 함수. 셸 밖(문이 없는 화면)에서는 null이라 부르는 쪽이 입구를 세우지 않는다. */
export function useOpenExternalAgentDoor(): ((request: ExternalAgentDoorRequest) => void) | null {
  return useContext(OpenDoorContext);
}

export function ExternalAgentDoorProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<ExternalAgentDoorRequest | null>(null);
  const open = useCallback((next: ExternalAgentDoorRequest) => setRequest(next), []);
  const close = useCallback(() => setRequest(null), []);
  return (
    <OpenDoorContext.Provider value={open}>
      {children}
      {request !== null && <Door request={request} onClose={close} />}
    </OpenDoorContext.Provider>
  );
}

function Door({ request, onClose }: { request: ExternalAgentDoorRequest; onClose: () => void }) {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const provided = isSurfaceProvided("hostedAgentPairing");
  // 설정 화면의 창과 같은 문턱: 서버가 주소 연결을 쓸 수 있다고 답한 때만 창이 선다.
  const oauth = useQuery({ ...hostedOauthAvailableQuery(workspaceId), enabled: provided });
  const refused = !provided || (oauth.isFetched && oauth.data !== true);
  const { groups } = useChannels(workspaceId);
  const { next } = request.entry;

  useEffect(() => {
    if (refused) onClose();
  }, [refused, onClose]);

  const channel = next.kind === "requestAddition"
    ? groups.channels.find((candidate) => uuidEq(candidate.id, next.channelId))
    : undefined;
  // 갈래는 코어 판정(`next`)이 정한다. 키는 그 갈래의 키와 같다(코어 `entry.ts`의 `dmLead` · `channelLead`).
  const lead = next.kind === "openDm"
    ? formatMessage("hostedAgents.entry.dmLead")
    : channel?.name !== undefined ? formatMessage("hostedAgents.entry.channelLead", { channel: channel.name }) : null;

  return (
    <OauthConnectDialog
      open={!refused && oauth.data === true}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      // 연결 값 흐름(프리셋 고르기)은 대화 위에 없다. 그 흐름이 사는 자리로 간다.
      onCredential={() => {
        onClose();
        navigate("/settings?section=agents");
      }}
      opener={request.opener ?? null}
      lead={lead}
      next={next}
    />
  );
}
