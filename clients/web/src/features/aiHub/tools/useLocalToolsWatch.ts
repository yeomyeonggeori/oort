import { useCallback, useEffect, useRef, useState } from "react";
import type {
  InstallOnlyToolId,
  LocalHarnessId,
  LocalToolProbe,
} from "@momo/core/features/hostedAgents/detect";
import { harnessPill, type HarnessPill } from "@momo/core/features/onboarding/aiConnect";
import { detectLocalTools } from "@/lib/tauri";

export type ToolsScanState = "scanning" | "ready" | "rescanned";

/**
 * 「내 도구」 4종 감지 + 전체 「다시 찾기」 훅 (#6494, ADR-0228 D1 · 상한 · 로1).
 *
 * - 데스크탑(`enabled === true`)에서 마운트 시 `detectLocalTools()`를 1회 부른다.
 * - 웹(`enabled === false`)에서는 셸 호출 0회이고 상태를 지어내지 않는다.
 * - `rescanAll()` 한 번으로 네 도구(`claude` · `codex` · `grok` · `gemini`)를
 *   한꺼번에 새로 읽고, 읽는 동안과 끝난 뒤 상태를 알린다.
 * - 앞 둘(`claude` · `codex`)의 로그인 알약도 같은 스캔 결과에서 읽으므로
 *   `detect_local_harnesses` 이중 호출이 없다.
 */
export function useLocalToolsWatch({ enabled }: { enabled: boolean }): {
  probes: LocalToolProbe[] | null;
  scanning: boolean;
  rescanned: boolean;
  scanState: ToolsScanState;
  pill: (id: LocalHarnessId) => HarnessPill;
  probeOf: (id: InstallOnlyToolId) => LocalToolProbe | null;
  rescanAll: () => void;
  recheck: (id: LocalHarnessId) => void;
} {
  const [probes, setProbes] = useState<LocalToolProbe[] | null>(null);
  const [scanning, setScanning] = useState<boolean>(enabled);
  const [rescanned, setRescanned] = useState<boolean>(false);
  const [rechecking, setRechecking] = useState<Partial<Record<LocalHarnessId, boolean>>>({});
  const alive = useRef(true);
  const scanningRef = useRef(enabled);
  const generation = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled) {
      scanningRef.current = false;
      setScanning(false);
      setProbes(null);
      setRescanned(false);
      return;
    }
    const mine = ++generation.current;
    scanningRef.current = true;
    setScanning(true);
    void detectLocalTools().then((next) => {
      if (!alive.current || generation.current !== mine) return;
      scanningRef.current = false;
      setProbes(next);
      setScanning(false);
    });
  }, [enabled]);

  const rescanAll = useCallback(() => {
    if (!enabled || scanningRef.current) return;
    const mine = ++generation.current;
    scanningRef.current = true;
    setScanning(true);
    void detectLocalTools().then((next) => {
      if (!alive.current || generation.current !== mine) return;
      scanningRef.current = false;
      setProbes(next);
      setScanning(false);
      setRescanned(true);
      setRechecking({});
    });
  }, [enabled]);

  const recheck = useCallback(
    (id: LocalHarnessId) => {
      if (!enabled) return;
      const mine = ++generation.current;
      setRechecking((prev) => ({ ...prev, [id]: true }));
      void detectLocalTools().then((next) => {
        if (!alive.current || generation.current !== mine) return;
        setProbes(next);
        setRechecking((prev) => ({ ...prev, [id]: false }));
      });
    },
    [enabled]
  );

  const pill = useCallback(
    (id: LocalHarnessId): HarnessPill => {
      if (scanning || rechecking[id]) return "checking";
      const found = probes?.find((row) => row.id === id) ?? null;
      return harnessPill(
        found ? { id, installed: found.installed, auth: found.auth } : null,
        { polling: false, expired: false }
      );
    },
    [probes, scanning, rechecking]
  );

  const probeOf = useCallback(
    (id: InstallOnlyToolId): LocalToolProbe | null =>
      probes?.find((row) => row.id === id) ?? null,
    [probes]
  );

  const scanState: ToolsScanState =
    scanning || probes === null ? "scanning" : rescanned ? "rescanned" : "ready";

  return {
    probes,
    scanning,
    rescanned,
    scanState,
    pill,
    probeOf,
    rescanAll,
    recheck,
  };
}
