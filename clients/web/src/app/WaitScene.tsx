import { useEffect, useState } from "react";
import { beginWait, turnWait, WAIT_WORDS, waitView } from "@momo/core/features/waiting/ladder";
import { ComettoLoader } from "@/design/brand/ComettoLoader";
import { ComettoMini } from "@/design/brand/ComettoMini";
import { cn } from "@/design/lib/cn";
import { useBrowserOffline } from "@/features/common/browserOffline";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { BootWait } from "./bootWait";
import { WAIT_LAYER_CLASS } from "./WaitLayer";

// =============================================================================
// 첫 로딩의 장면 (#8097, 확정 시안 logo-motion B 「굴러와요」). 언제 무엇을 하는지는 코어의 차례(`features/waiting/ladder`)가 정한다.
//
// 큰 그림이 늦으면(느린 망) 한 색 얼굴이 먼저 서고, 그림이 오면 바뀐다. 느리거나 끊기면 그림 아래에 한 줄이 선다 — 그림의 자리는 밀지 않는다.
// 「불러오는 중」은 `RestoringScreen` 이 화면을 읽어 주는 기능에만 말하고, 여기의 한 줄은 눈에도 귀에도 닿는다.
// =============================================================================

/** 큰 그림을 이만큼 기다려 보고 작은 얼굴을 세운다. 곧 올 그림 앞에 다른 얼굴이 번쩍이지 않게 한다. */
export const STAND_IN_MS = 700;

export function WaitScene({ wait }: { wait: BootWait }) {
  const formatMessage = useFormatMessage();
  const offline = useBrowserOffline();
  const ready = wait.done !== null;
  const [ladder, setLadder] = useState(() => beginWait(wait.since, { offline }));
  const turned = turnWait(ladder, wait.done ?? performance.now(), { offline, ready });
  if (turned !== ladder) setLadder(turned);
  const { act, word, next } = waitView(turned, performance.now());
  // 차례가 다음 칸으로 넘어갈 때 한 번 다시 그린다. 그 사이에는 그리지 않는다.
  const [, wake] = useState(0);
  useEffect(() => {
    if (next === null) return;
    const timer = window.setTimeout(() => wake((turn) => turn + 1), next + 1);
    return () => window.clearTimeout(timer);
  });

  const [shown, setShown] = useState(false);
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), STAND_IN_MS);
    return () => window.clearTimeout(timer);
  }, []);
  // 물러나는 동안 마지막 말을 들고 있는다: 그림과 함께 옅어진다.
  const [said, setSaid] = useState(word);
  if (act !== "leave" && word !== said) setSaid(word);

  if (act === "none") return null;
  const words = said ? WAIT_WORDS[said] : null;
  return (
    <div data-testid="boot-wait" data-act={act} className={cn("cometto-wait", WAIT_LAYER_CLASS)}>
      <div className="relative grid size-loader-hero place-items-center">
        <ComettoLoader act={act} onShown={() => setShown(true)} className="absolute inset-0" />
        {late && !shown && <ComettoMini still={act === "off"} className="cometto-wait-stand-in size-control-lg" />}
        <div role="status" className="cometto-wait-words">
          {words && <p className="text-heading font-semibold text-ink">{formatMessage(words.title)}</p>}
          {words?.detail && <p className="mt-1 text-label text-ink-muted">{formatMessage(words.detail)}</p>}
        </div>
      </div>
    </div>
  );
}
