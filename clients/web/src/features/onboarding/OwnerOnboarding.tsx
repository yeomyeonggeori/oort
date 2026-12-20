import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import type { LoginResponse, Member } from "@momo/core/lib/api";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { onboardingDots } from "@momo/core/features/onboarding/guide";
import { titlebarDragProps } from "@/app/sidebarPane";
import { IS_TAURI } from "@/lib/env";
import { resolveOwnerOnboardingStage } from "@/features/auth/onboardingFlow";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { OnboardingDots } from "./guide/OnboardingDots";
import { OnboardingFrame } from "./guide/OnboardingFrame";
import {
  clearOwnerOnboardingFlag,
  acceptSeedWorkspace,
  ownerOnboardingS1IsReoffer,
  readOwnerOnboardingFlagKey,
  readOwnerOnboardingStage,
  subscribeOwnerOnboarding,
} from "./ownerOnboardingStore";
import { WorkspaceProfileStage } from "./WorkspaceProfileStage";

// Reading this as: onboarding post-claim stage chrome for internal team users
// on web+Tauri, density 5/10, motion 2/10.
//
// Table-driven: this file mounts whatever `resolveOwnerOnboardingStage`
// returns from the pending marker. S1 uses the onboarding 2.0 frame
// (ADR-0193 D11, #2811): 새벽하늘 바닥 위 질문, 코메토 머리, 점 줄. The stage
// says its own question through KomettoGuide because only the stage knows its
// state (발급 뒤 기쁨, 실패 당황). Skipping S1 after a non-field failure keeps
// the `workspace-profile` marker so a reload offers S1 again.
//
// 2026-12-10 증보(#6840, ADR-0185 · ADR-0193 D20 · D26): 들어오기 안의 첫 주인 단계는 워크스페이스 ·
// 내 이름 하나다. 초대 · 팀 AI는 화면 전체로 서지 않고 첫 대화의 「시작 카드」가 지금 화면(설정 ›
// 멤버와 초대 · AI 화면)을 연다. S1을 건너뛰면 이번 실행의 들어오기는 끝내고(다음은 들어온 뒤
// 온보딩) S1 표지는 남겨 다음 실행에 다시 묻는다.

export function OwnerOnboarding({
  session,
  replaceSessionMember,
  onFinished,
}: {
  session: LoginResponse;
  replaceSessionMember: (member: Member) => void;
  onFinished: () => void;
}) {
  // 표지가 바뀌면 다시 그린다.
  useSyncExternalStore(
    subscribeOwnerOnboarding,
    readOwnerOnboardingFlagKey,
    readOwnerOnboardingFlagKey
  );
  const pending = readOwnerOnboardingStage();
  // 이 화면이 첫 질문(claim 직후)이 아니라 재질문이면 「이대로 쓸게요」를 준다(#3714).
  const [s1Reoffer] = useState(() => ownerOnboardingS1IsReoffer());
  const stage = resolveOwnerOnboardingStage(pending);
  // 단계 id가 점 줄의 화면 id와 같다(`OnboardingScreen`).
  const dots = onboardingDots("claim", stage);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const workspace = useQuery({
    queryKey: workspaceIdentityKey(session.member.workspaceId),
    queryFn: () => fetchWorkspace(session.member.workspaceId),
    retry: false,
  });

  useEffect(() => {
    headingRef.current?.focus();
  }, [stage]);

  // S1을 끝냈다: 표지를 지우고 들어오기를 끝낸다.
  function finishStage() {
    clearOwnerOnboardingFlag("workspace-profile");
    onFinished();
  }

  // S1을 건너뛰었다: 표지는 남기고(다음 실행이 다시 묻는다, ADR-0185 §5-1) 이번 실행의 들어오기를 끝낸다.
  function handleSkipS1() {
    onFinished();
  }

  function handleAcceptDefault() {
    acceptSeedWorkspace();
    finishStage();
  }

  return (
    <OnboardingFrame
      top={
        <header
          className="onboarding-step-chrome"
          data-testid="onboarding-step-chrome"
          {...titlebarDragProps(IS_TAURI)}
        >
          <span />
          <OnboardingDots dots={dots} />
          <span aria-hidden="true" />
        </header>
      }
    >
      <WorkspaceProfileStage
        workspaceId={session.member.workspaceId}
        memberHandle={session.member.handle}
        memberDisplayName={session.member.displayName}
        workspaceName={workspace.data?.name}
        workspaceUpdatedAtMs={workspace.data?.updatedAtMs}
        replaceSessionMember={replaceSessionMember}
        onComplete={finishStage}
        onSkip={handleSkipS1}
        onAcceptDefault={s1Reoffer ? handleAcceptDefault : undefined}
        headingRef={headingRef}
      />
    </OnboardingFrame>
  );
}
