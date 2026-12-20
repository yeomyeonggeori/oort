import { useState } from "react";
import type { PlainMessageKey } from "@momo/core/i18n";
import {
  GUIDE_STATE_TABLE,
  KOMETTO_EXPRESSION_NAME_KEYS,
  expressionForState,
  onboardingDots,
  type GuideState,
} from "@momo/core/features/onboarding/guide";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { KOMETTO_ASSETS_PLACEHOLDER } from "./komettoExpressions";
import { KomettoGuide } from "./KomettoGuide";
import { OnboardingDots } from "./OnboardingDots";
import { ONBOARDING_ACTION_CLASS, ONBOARDING_FIELD_CLASS } from "./OnboardingFrame";

/** 갤러리 견본 문장. 상태마다 한 문장(해요체)이고, 실제 화면 문구는 OB2-2~5가 정한다. */
const SAMPLE_LINE_KEYS = {
  awaiting: "onboarding.guideGallery.whereTo",
  checking: "onboarding.aiConnectStage.probing",
  success: "onboarding.aiConnectStage.foundClaude",
  trouble: "onboarding.guideGallery.serverTrouble",
  preparing: "onboarding.guideGallery.preparing",
  skipped: "onboarding.guideGallery.reentry",
} as const satisfies Record<GuideState, PlainMessageKey>;

/**
 * 디자인 갤러리의 온보딩 2.0 틀 견본 (#2807 OB2-1). 새벽하늘 바닥 위에
 * 상태 → 표정 여섯 줄, 진행 점 세 경로, 표정 전환(크로스페이드·기쁨 흔들기)을
 * 직접 눌러 보는 칸, 히어로 크기, 입력 그릇과 행동을 둔다.
 */
export function OnboardingGuideGallery() {
  const formatMessage = useFormatMessage();
  const [live, setLive] = useState<GuideState>("checking");
  return (
    <section
      data-testid="onboarding-guide-gallery"
      className="flex flex-col gap-3 border-b border-line py-6"
    >
      <h2 className="text-title font-medium text-ink">{formatMessage("onboarding.guideGallery.heading")}</h2>
      <p className="text-meta text-ink-muted">
        {KOMETTO_ASSETS_PLACEHOLDER
          ? formatMessage("onboarding.guideGallery.temporaryArt")
          : formatMessage("onboarding.guideGallery.finalArt")}
      </p>

      <div
        className="onboarding-canvas relative flex flex-col gap-6 overflow-hidden rounded-2xl p-6"
        data-testid="onboarding-guide-gallery-canvas"
      >
        <div className="onboarding-canvas-stars" aria-hidden="true" />

        <div className="relative flex flex-col gap-4">
          <h3 className="text-body font-medium text-ink-muted">{formatMessage("onboarding.guideGallery.progress")}</h3>
          <dl className="grid grid-cols-2 items-center gap-3 text-meta text-ink-muted">
            <dt>{formatMessage("onboarding.guideGallery.signIn")}</dt>
            <dd><OnboardingDots dots={onboardingDots("login", "sign-in")} /></dd>
            <dt>{formatMessage("onboarding.guideGallery.signInAi")}</dt>
            <dd>
              <OnboardingDots
                dots={onboardingDots("login", "ai-connect", { aiConnect: true })}
              />
            </dd>
            <dt>{formatMessage("onboarding.guideGallery.invite")}</dt>
            <dd><OnboardingDots dots={onboardingDots("invite", "join")} /></dd>
            <dt>{formatMessage("onboarding.guideGallery.claimSecond")}</dt>
            <dd><OnboardingDots dots={onboardingDots("claim", "workspace-profile")} /></dd>
            <dt>{formatMessage("onboarding.guideGallery.claimAi")}</dt>
            <dd><OnboardingDots dots={onboardingDots("claim", "ai-connect")} /></dd>
          </dl>
        </div>

        <div className="relative flex flex-col gap-4">
          <h3 className="text-body font-medium text-ink-muted">{formatMessage("onboarding.guideGallery.expressions")}</h3>
          <ul className="grid gap-4 md:grid-cols-2">
            {GUIDE_STATE_TABLE.map((row) => (
              <li key={row.state} className="flex flex-col gap-2">
                <span className="text-meta text-ink-muted">
                  {formatMessage(KOMETTO_EXPRESSION_NAME_KEYS[row.expression])}: {formatMessage(row.meaningKey)}
                </span>
                <KomettoGuide expression={row.expression} line={formatMessage(SAMPLE_LINE_KEYS[row.state])} />
              </li>
            ))}
          </ul>
        </div>

        <div className="relative flex flex-col gap-4">
          <h3 className="text-body font-medium text-ink-muted">
            {formatMessage("onboarding.guideGallery.transitions")}
          </h3>
          <div className="flex flex-wrap gap-2" role="group" aria-label={formatMessage("onboarding.guideGallery.pickState")}>
            {GUIDE_STATE_TABLE.map((row) => (
              <Button
                key={row.state}
                type="button"
                size="sm"
                variant={live === row.state ? "default" : "secondary"}
                aria-pressed={live === row.state}
                data-testid={`onboarding-guide-live-${row.state}`}
                onClick={() => setLive(row.state)}
              >
                {formatMessage(KOMETTO_EXPRESSION_NAME_KEYS[row.expression])}
              </Button>
            ))}
          </div>
          <div className="onboarding-frame-col" data-testid="onboarding-guide-live">
            <KomettoGuide
              expression={expressionForState(live)}
              line={formatMessage(SAMPLE_LINE_KEYS[live])}
              detail={formatMessage("onboarding.guideGallery.pickStateDetail")}
            />
            <label className="flex flex-col gap-1 text-body text-ink-muted">
              {formatMessage("auth.entry.addressLabel")}
              <Input
                className={ONBOARDING_FIELD_CLASS}
                placeholder={formatMessage("onboarding.guideGallery.addressExample")}
              />
            </label>
            <Button type="button" className={ONBOARDING_ACTION_CLASS}>
              {formatMessage("auth.navigation.continue")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={ONBOARDING_ACTION_CLASS}
              data-variant="secondary"
            >
              {formatMessage("onboarding.guideGallery.otherServer")}
            </Button>
          </div>
        </div>

        <div className="relative flex flex-col gap-4">
          <h3 className="text-body font-medium text-ink-muted">{formatMessage("onboarding.guideGallery.hero")}</h3>
          <KomettoGuide
            size="hero"
            expression="happy"
            line={formatMessage("onboarding.guideGallery.greeting")}
            detail={formatMessage("onboarding.guideGallery.whereTo")}
          />
        </div>
      </div>
    </section>
  );
}
