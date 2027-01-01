import { Mic } from "lucide-react";
import { IconButton } from "@/design/ui/icon-button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { warmOn } from "@/lib/lazyPart";
import { VoiceParts } from "./LazyVoiceParts";
import type { Dictation } from "./useDictation";

const WARM = warmOn(VoiceParts);

/** 입력창 도구 줄의 마이크(시계 왼쪽). 맥 앱이 아니면 서지 않는다: 눌러도 아무 일 없는 단추를 두지 않는다. */
export function VoiceMicButton({
  voice,
  disabled = false,
  settledWhenDisabled = false,
  testId,
}: {
  voice: Dictation;
  disabled?: boolean;
  settledWhenDisabled?: boolean;
  testId: string;
}) {
  const formatMessage = useFormatMessage();
  if (!voice.on) return null;
  return (
    <IconButton
      type="button"
      label={formatMessage("dictation.mic.label")}
      tooltipSide="top"
      className={settledWhenDisabled ? "tap-target shrink-0 disabled:opacity-100" : "tap-target shrink-0"}
      disabled={disabled || voice.taken || voice.notice === "getting"}
      busy={voice.phase === "starting"}
      data-testid={testId}
      onClick={() => voice.press()}
      {...WARM}
    >
      <Mic aria-hidden="true" />
    </IconButton>
  );
}
