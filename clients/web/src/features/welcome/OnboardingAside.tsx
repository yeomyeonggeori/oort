import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { OnboardingAsideContext } from "./onboardingFlowSlot";

// =============================================================================
// 온보딩 틀의 오른쪽 자리 (#8091, 시안 O4a ~ O4d).
//
// 틀은 빈 자리를 늘 세워 두고(폭 0), 장이 칸을 세우면 자리가 열린다. 안쪽 상자의 폭은 처음부터
// 다 열린 폭이라 열고 닫는 동안 안의 터미널이 줄을 다시 접지 않는다. 닫을 때는 자리가 다 접힌
// 뒤에 칸을 걷는다.
// =============================================================================

/** 접히는 움직임(`--motion-arrival`)이 끝나고도 남는 시간. 이 뒤에 칸을 걷는다. */
const CLOSED_AFTER_MS = 700;

/** 오른쪽 자리에 `children`을 세운다. `open`이 꺼지면 접힌 뒤 걷는다. */
export function OnboardingAside({ open, children }: { open: boolean; children: ReactNode }) {
  const host = useContext(OnboardingAsideContext);
  const setOpen = host?.setOpen;
  const lastRef = useRef<ReactNode>(null);
  if (open) lastRef.current = children;
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);

  useEffect(() => {
    setOpen?.(open);
    if (open) return;
    const timer = window.setTimeout(() => {
      lastRef.current = null;
      setMounted(false);
    }, CLOSED_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [open, setOpen]);
  useEffect(() => () => setOpen?.(false), [setOpen]);

  if (!host?.element || !mounted) return null;
  return createPortal(open ? children : lastRef.current, host.element);
}
