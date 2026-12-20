import { useEffect, useState, type AnimationEvent } from "react";
import { Link } from "react-router-dom";
import { cn } from "@/design/lib/cn";
import {
  WELCOME_KICKOFF_EXIT_ANIMATION_NAME,
  WELCOME_KICKOFF_EXIT_CLASS,
} from "@/design/motion";
import { KomettoFace } from "@/features/onboarding/guide/KomettoFace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  WELCOME_BACKSTOP_DETAIL_KEY,
  WELCOME_BACKSTOP_HREF,
  WELCOME_BACKSTOP_LINK_LABEL,
  WELCOME_BACKSTOP_TITLE_KEY,
  WELCOME_BAND_EXPRESSION,
  WELCOME_BAND_JOY_COPY_KEY,
  WELCOME_BAND_JOY_HOLD_MS,
  WELCOME_BAND_SLEEPY_COPY_KEY,
  decideWelcomeBand,
  welcomeBandWorkingCopy,
  type WelcomeBandSpeaker,
  type WelcomeKickoffPhase,
} from "./welcomeKickoff";

// Reading this as: first-conversation channel band for internal team users on
// web+Tauri, density 6/10, motion 2/10.

// =============================================================================
// 첫 대화 코메토 띠 (#2817, ADR-0193 D5·D11, ADR-0181 D7).
//
// 예전 킥오프 스테이지(타임라인 머리 행의 별자리)를 시안 D5 `.kband`로 바꿨다.
// 자리는 타임라인 아래·컴포저 바로 위다. 「폰에서도」 카드(#2818)는 이제 글 목록 위의
// 「시작 카드」 묶음 안에 서서(#6840, ADR-0193 D26 — 카드 묶음 → 글 → 띠 → 입력창) 이 띠와
// 함께 설 수 있고 겹치지 않는다. 이 띠는 킥오프 phase가 stage·backstop·exiting일 때만 선다.
//
// 상태와 표정은 1:1이고 문장이 함께 간다(D11).
//   - 오기 전: 작업 중 + 「{에이전트}가 인사하러 오고 있어요.」
//   - 세션 대기(내 에이전트가 잠들어 있음): 졸림 + 「에이전트가 깨어나면 바로 인사해요.」
//   - 120s 백스톱: 작업 중 + 「아직 준비하고 있어요.」 + 에이전트 허브 링크
//   - 첫 말 도착: 기쁨 + 「첫 대화가 시작됐어요.」 → 잠시 뒤 띠가 접힌다
// 진행 점은 없다. 토스트가 아니다(ADR-0182): 채널 안 제자리에 산다.
// reduced-motion이면 표정만 바뀌고(`KomettoFace`가 크로스페이드·흔들기를 끈다)
// 띠는 접히지 않고 바로 빠진다.
// =============================================================================

export function WelcomeKickoffStage({
  phase,
  reducedMotion,
  speaker,
  onExitComplete,
}: {
  phase: Exclude<WelcomeKickoffPhase, "hidden">;
  reducedMotion: boolean;
  speaker: WelcomeBandSpeaker;
  onExitComplete: () => void;
}) {
  const formatMessage = useFormatMessage();
  const state = decideWelcomeBand({ phase, sleepy: speaker.sleepy }) ?? "working";
  const exiting = phase === "exiting";
  const [collapsing, setCollapsing] = useState(false);
  if (!exiting && collapsing) setCollapsing(false);

  useEffect(() => {
    if (!exiting) return;
    const timer = window.setTimeout(() => {
      if (reducedMotion) onExitComplete();
      else setCollapsing(true);
    }, WELCOME_BAND_JOY_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [exiting, reducedMotion, onExitComplete]);

  const handleAnimationEnd = (event: AnimationEvent<HTMLDivElement>) => {
    if (!collapsing || event.target !== event.currentTarget) return;
    if (event.animationName !== WELCOME_KICKOFF_EXIT_ANIMATION_NAME) return;
    onExitComplete();
  };

  const working = welcomeBandWorkingCopy(speaker.name);
  const title =
    state === "joy"
      ? formatMessage(WELCOME_BAND_JOY_COPY_KEY)
      : state === "sleepy"
        ? formatMessage(WELCOME_BAND_SLEEPY_COPY_KEY)
        : state === "backstop"
          ? formatMessage(WELCOME_BACKSTOP_TITLE_KEY)
          : formatMessage(working.key, working.values as never);

  const linkSlot = "\uFFFC";
  const [beforeLink, afterLink] = state === "backstop"
    ? formatMessage(WELCOME_BACKSTOP_DETAIL_KEY, { link: linkSlot }).split(linkSlot)
    : [];

  return (
    <div
      className={cn(
        "welcome-band kometto-band",
        collapsing && WELCOME_KICKOFF_EXIT_CLASS
      )}
      data-testid={state === "backstop" ? "welcome-kickoff-backstop" : "welcome-kickoff-stage"}
      data-state={state}
      onAnimationEnd={handleAnimationEnd}
    >
      <div className="welcome-band-clip">
        <section
          className="flex items-center gap-3 rounded-lg bg-surface-muted py-2 pl-2 pr-card"
          aria-label={formatMessage("onboarding.welcomeBand.label")}
        >
          <KomettoFace expression={WELCOME_BAND_EXPRESSION[state]} size="band" />
          <div role="status" className="min-w-0 flex-1 break-keep">
            <p className="text-body font-semibold text-ink">{title}</p>
            {state === "backstop" && (
              <p className="text-meta text-ink-muted">
                {beforeLink}
                <Link
                  to={WELCOME_BACKSTOP_HREF}
                  className="touch-target press rounded-sm text-ink underline underline-offset-2 hover:text-ink-muted focus-visible:focus-ring"
                >
                  {formatMessage(WELCOME_BACKSTOP_LINK_LABEL)}
                </Link>
                {afterLink}
              </p>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
