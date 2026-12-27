import { useId, useState } from "react";
import { useSession } from "@/app/session";
import { Switch } from "@/design/ui/switch";
import { SettingsRow } from "@/features/settings/shell/SettingsRow";
import { SettingsSection } from "@/features/settings/shell/SettingsSection";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { setAppRunsOn } from "./appRuns";
import { useAppRunsStep, useAppRunsSwitch } from "./useAppRuns";

/**
 * 설정 › 업데이트 › 「앱이 꺼진 횟수 보내기」 (#8174, ADR-0238 D4). 이 맥만의 스위치다. 끄면 세기를 멈추고 안 보낸 것을 지운다.
 * 받지 않는 서버에서는 켤 것이 없어 스위치가 서지 않는다(폰과 같다). 세지 않는 판(브라우저 · 개발용 빌드)에는 줄이 없다.
 */
export function AppRunsSettingSection() {
  return useAppRunsSwitch().counts ? <Section /> : null;
}

function Section() {
  const formatMessage = useFormatMessage();
  const id = useId();
  const { on } = useAppRunsSwitch();
  /** 셸이 적지 못한 쪽. 스위치는 그대로이고, 까닭을 줄 안에서 말한다(#8126). */
  const [failed, setFailed] = useState<"on" | "off" | null>(null);
  const { takes } = useAppRunsStep(useSession().workspaceId);
  const detail =
    takes === false ? "appRuns.setting.notTaken" : on ? "appRuns.setting.on" : "appRuns.setting.off";
  return (
    <SettingsSection testId="app-runs-setting">
      <SettingsRow
        label={formatMessage("appRuns.setting.title")}
        description={
          <>
            {formatMessage(detail)}
            {failed !== null && (
              <span role="alert" className="block text-danger" data-testid="app-runs-switch-failed">
                {formatMessage(failed === "on" ? "appRuns.setting.onFailed" : "appRuns.setting.offFailed")}
              </span>
            )}
          </>
        }
        labelId={`${id}-label`}
        descriptionId={`${id}-detail`}
        keep
      >
        {takes !== false && (
          <Switch
            checked={on}
            onCheckedChange={(next) => {
              setFailed(null);
              setAppRunsOn(next).catch(() => setFailed(next ? "on" : "off"));
            }}
            labelledBy={`${id}-label`}
            describedBy={`${id}-detail`}
            testId="app-runs-switch"
          />
        )}
      </SettingsRow>
    </SettingsSection>
  );
}
