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
  const epochRef = useRef(0);
  const startedSeq = useRef(0);
  const appliedSeq = useRef(0);
  const scanInFlight = useRef(0);
  const recheckInFlight = useRef<Partial<Record<LocalHarnessId, number>>>({});

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const applyProbes = useCallback((seq: number, next: LocalToolProbe[]) => {
    if (seq < appliedSeq.current) return;
    appliedSeq.current = seq;
    setProbes(next);
  }, []);

  const runFullScan = useCallback(
    (markRescanned: boolean) => {
      const epoch = epochRef.current;
      const mine = ++startedSeq.current;
      scanInFlight.current += 1;
      setScanning(true);
      void (async () => {
        try {
          const next = await detectLocalTools();
          if (!alive.current || epochRef.current !== epoch) return;
          applyProbes(mine, next);
          if (markRescanned) setRescanned(true);
        } catch {
          // detectLocalTools는 내부에서 실패를 잡지만, 거절돼도 바쁨을 반드시 푼다.
        } finally {
          if (alive.current && epochRef.current === epoch) {
            scanInFlight.current = Math.max(0, scanInFlight.current - 1);
            if (scanInFlight.current === 0) {
              setScanning(false);
            }
          }
        }
      })();
    },
    [applyProbes]
  );

  useEffect(() => {
    if (!enabled) {
      epochRef.current += 1;
      appliedSeq.current = 0;
      scanInFlight.current = 0;
      recheckInFlight.current = {};
      setScanning(false);
      setRechecking({});
      setProbes(null);
      setRescanned(false);
      return;
    }
    runFullScan(false);
  }, [enabled, runFullScan]);

  const rescanAll = useCallback(() => {
    if (!enabled || scanInFlight.current > 0) return;
    runFullScan(true);
  }, [enabled, runFullScan]);

  const recheck = useCallback(
    (id: LocalHarnessId) => {
      if (!enabled) return;
      const epoch = epochRef.current;
      const mine = ++startedSeq.current;
      recheckInFlight.current[id] = (recheckInFlight.current[id] ?? 0) + 1;
      setRechecking((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
      void (async () => {
        try {
          const next = await detectLocalTools();
          if (!alive.current || epochRef.current !== epoch) return;
          applyProbes(mine, next);
        } catch {
          // detectLocalTools는 내부에서 실패를 잡지만, 거절돼도 바쁨을 반드시 푼다.
        } finally {
          if (alive.current && epochRef.current === epoch) {
            const left = Math.max(0, (recheckInFlight.current[id] ?? 1) - 1);
            recheckInFlight.current[id] = left;
            if (left === 0) {
              setRechecking((prev) => (prev[id] ? { ...prev, [id]: false } : prev));
            }
          }
        }
      })();
    },
    [enabled, applyProbes]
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
