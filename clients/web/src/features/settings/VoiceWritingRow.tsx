import { useEffect, useRef, useState } from "react";
import { Button } from "@/design/ui/button";
import { dropDictation, keptDictation } from "@/lib/tauriDictation";
import { isMacDesktop } from "@/lib/tauri";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsRow } from "./shell/SettingsRow";
import { SettingsSection } from "./shell/SettingsSection";

// Reading this as: 설정 > 기기의 한 줄 for internal team users on the Mac app, density 6/10, motion 0/10.
//
// 말로 쓰기에 받아 둔 파일의 크기와 「지우기」(#8098, ADR-0232 증보 2의 6). 받아 둔 것이 없으면 줄도 없다: 처음 받는 자리는 입력창의 마이크다.
// 확인을 묻지 않는다. 내 것이 사라지지 않고, 마이크를 다시 누르면 다시 받는다.

const MB = 1_000_000;

export function VoiceWritingRow() {
  const formatMessage = useFormatMessage();
  const [kept, setKept] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    if (isMacDesktop()) {
      keptDictation().then(
        (bytes) => alive.current && setKept(bytes),
        () => undefined
      );
    }
    return () => {
      alive.current = false;
    };
  }, []);
  if (kept === 0) return null;

  const forget = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await dropDictation("kept");
      if (alive.current) setKept(0);
    } catch {
      if (alive.current) setFailed(true);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <SettingsSection testId="voice-writing-section">
      <SettingsRow
        label={formatMessage("dictation.settings.label")}
        description={formatMessage("dictation.settings.size", { size: Math.max(1, Math.round(kept / MB)) })}
        testId="voice-writing-row"
      >
        <Button type="button" size="sm" variant="secondary" busy={busy} onClick={() => void forget()} data-testid="voice-writing-delete">
          {formatMessage("dictation.settings.delete")}
        </Button>
      </SettingsRow>
      {failed && <SettingsRow label={formatMessage("dictation.settings.deleteFailed")} plain role="alert" />}
    </SettingsSection>
  );
}
