import { useEffect, useState, type ReactNode } from "react";
import { HashRouter } from "react-router-dom";
import type { LoginResponse, Member } from "@momo/core/lib/api";
import { SessionProvider } from "@/app/session";
import { ConnectionProvider } from "@/features/common/connectionModel";
import { FirstAgentStage } from "@/features/welcome/FirstAgentStage";
import { OnboardingFlow } from "@/features/welcome/OnboardingFlow";
import {
  createRealtime,
  resolveSpikeRealtimeUrl,
  type RealtimeHandle,
  type RealtimeStatus,
} from "@/lib/realtime";

function FirstRunSession({
  session,
  replaceSessionMember,
  children,
}: {
  session: LoginResponse;
  replaceSessionMember: (member: Member) => void;
  children: ReactNode;
}) {
  const [realtime, setRealtime] = useState<RealtimeHandle | null>(null);
  const [connStatus, setConnStatus] = useState<RealtimeStatus>("connecting");
  useEffect(() => {
    const handle = createRealtime(
      resolveSpikeRealtimeUrl(session.realtimeWebSocketUrl),
      setConnStatus,
      // 방 구독이 개인 채널로 옮겨 온 그 방의 프레임도 받는다(ADR-0177 증보 2026-11-14 D17).
      session.member.id
    );
    setRealtime(handle);
    return () => {
      handle.dispose();
      setRealtime(null);
    };
  }, [session.realtimeWebSocketUrl, session.member.id]);

  return (
    <SessionProvider
      value={{
        session,
        workspaceId: session.member.workspaceId,
        realtime,
        connStatus,
        logout: () => undefined,
        replaceSessionMember,
      }}
    >
      {/* 첫 실행 화면의 쓰기 게이트(`useOffline`)도 같은 연결 상태 모델을 읽는다(#5220). 셸과 같은 입력을 넣는 한 벌이다. */}
      <ConnectionProvider>
        <HashRouter useTransitions={false}>{children}</HashRouter>
      </ConnectionProvider>
    </SessionProvider>
  );
}

/** 들어온 뒤 한 번 서는 온보딩 (#6725). 다시 올 일이 드물어 따로 받는 묶음이다(`app/screens.tsx`, #8029). */
export function FirstRunScreens({
  session,
  replaceSessionMember,
  flow,
  onLeave,
}: {
  session: LoginResponse;
  replaceSessionMember: (member: Member) => void;
  /** 거짓이면 캡처 자세(design 모드): 흐름을 지나지 않고 장 하나를 그대로 세운다. 멈춘 장도 쓰지 않는다. */
  flow: boolean;
  onLeave: () => void;
}) {
  return (
    <FirstRunSession session={session} replaceSessionMember={replaceSessionMember}>
      {flow ? <OnboardingFlow onLeave={onLeave} /> : <FirstAgentStage onContinue={onLeave} mode="onboarding" />}
    </FirstRunSession>
  );
}
