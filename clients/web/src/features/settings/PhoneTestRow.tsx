import { useEffect, useRef, useState } from "react";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { readPushTestOffered, runPushTest } from "@momo/core/features/settings/pushTest";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { phoneTestQueryKey } from "./notificationRulesKey";
import { SettingsRow } from "./shell/SettingsRow";

// 정말 폰에 오는지 눌러 본다 (#4342, 확정 시안 2장 A). 여기서 아는 것은 「보냈다」까지다: 떴는지는 폰을 보면 안다.

type TestView = "idle" | "sending" | "sent" | "failed";

const LINE: Record<TestView, PlainMessageKey | null> = {
  idle: null,
  sending: "settings.pushTest.sending",
  sent: "settings.pushTest.sent",
  failed: "settings.pushTest.unreached",
};

export function PhoneTestRow({ offline }: { offline: boolean }) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  // 옛 서버와 이 길이 닫힌 계정에는 줄이 없다. 답을 모르는 동안도 세우지 않는다: 섰다가 사라지는 줄이 되지 않게.
  const offered = useGuardedCachedQuery({
    queryKey: phoneTestQueryKey(workspaceId),
    queryFn: () => readPushTestOffered(workspaceId),
    retry: false,
    staleTime: Infinity,
  });
  const [view, setView] = useState<TestView>("idle");
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  if (offered.data !== true) return null;

  const send = async () => {
    setView("sending");
    const outcome = await runPushTest(
      workspaceId,
      (ms) => new Promise((done) => window.setTimeout(done, ms)),
      () => gone.current
    );
    if (gone.current) return;
    // 1분에 셋을 넘겼다: 보내지 않았으니 왔다고도 안 왔다고도 하지 않는다.
    setView(outcome === "sent" ? "sent" : outcome === "failed" ? "failed" : "idle");
  };
  const line = LINE[view];
  return (
    <SettingsRow
      label={formatMessage("settings.pushTest.phoneTitle")}
      description={
        <span role="status" className={view === "failed" ? "text-danger" : undefined} data-testid="phone-test-status">
          {line === null ? null : formatMessage(line)}
        </span>
      }
      keep
      testId="phone-test-row"
    >
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="tap-target"
        busy={view === "sending"}
        disabled={offline}
        data-testid="phone-test-send"
        onClick={() => void send()}
      >
        {formatMessage(view === "sent" || view === "failed" ? "settings.pushTest.again" : "settings.pushTest.send")}
      </Button>
    </SettingsRow>
  );
}
