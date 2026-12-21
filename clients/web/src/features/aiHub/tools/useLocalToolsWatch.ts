import { useCallback, useEffect, useRef, useState } from "react";
import type {
  InstallOnlyToolId,
  LocalHarnessId,
  LocalToolProbe,
} from "@momo/core/features/hostedAgents/detect";
import {
  harnessPill,
  loginPollNext,
  type HarnessPill,
} from "@momo/core/features/onboarding/aiConnect";
import { detectLocalTools } from "@/lib/tauri";

export type ToolsScanState = "scanning" | "ready" | "rescanned";

interface LoginWatch {
  polling: boolean;
  expired: boolean;
}

const IDLE_WATCH: LoginWatch = { polling: false, expired: false };

export interface LocalToolsWatchFixture {
  probes: LocalToolProbe[] | null;
  watch?: Partial<Record<LocalHarnessId, LoginWatch>>;
}

/**
 * 「내 도구」 · 첫 실행 4종 감지 + 전체 「다시 찾기」 훅 (#6494 · #6616, ADR-0228 D1 · 로1 · 로2).
 *
 * - 데스크탑(`enabled === true`)에서 마운트 시 `detectLocalTools()`를 1회 부른다.
 * - 웹(`enabled === false`)에서는 셸 호출 0회이고 상태를 지어내지 않는다.
 * - `rescanAll()` 한 번으로 네 도구(`claude` · `codex` · `grok` · `antigravity`)를
 *   한꺼번에 새로 읽고, 읽는 동안과 끝난 뒤 상태를 알린다.
 * - `startLoginWatch(id)`는 PTY 폴백(터미널 복사) 뒤 완료 기준으로 2초마다 다시 물어
 *   로그인 완료를 감지한다. 뒤 두 도구(`grok` · `antigravity`)는 로그인 상태를 묻지 않는다.
 * - `fixture`가 있으면(design 캡처) 셸을 부르지 않고 그 값을 쓴다.
 */
export function useLocalToolsWatch({
  enabled,
  fixture = null,
}: {
  enabled: boolean;
  fixture?: LocalToolsWatchFixture | null;
}): {
  probes: LocalToolProbe[] | null;
  scanning: boolean;
  rescanned: boolean;
  scanState: ToolsScanState;
  pill: (id: LocalHarnessId) => HarnessPill;
  probeOf: (id: InstallOnlyToolId) => LocalToolProbe | null;
  rescanAll: () => void;
  /** 진행 중인 스캔이 있어도 새 회차 스캔을 강제로 시작한다(MA9 복귀·재확인 겹침 방어). */
  forceRescanAll: () => Promise<void>;
  recheck: (id: LocalHarnessId) => void;
  startLoginWatch: (id: LocalHarnessId) => void;
} {
  const [probes, setProbes] = useState<LocalToolProbe[] | null>(
    fixture ? fixture.probes : null
  );
  const [scanning, setScanning] = useState<boolean>(
    fixture ? fixture.probes === null : enabled
  );
  const [scanFailed, setScanFailed] = useState<boolean>(false);
  const [rescanned, setRescanned] = useState<boolean>(false);
  const [rechecking, setRechecking] = useState<Partial<Record<LocalHarnessId, boolean>>>({});
  const [loginWatch, setLoginWatch] = useState<Partial<Record<LocalHarnessId, LoginWatch>>>(
    fixture?.watch ?? {}
  );
  const alive = useRef(true);
  const epochRef = useRef(0);
  const startedSeq = useRef(0);
  const appliedSeq = useRef(0);
  const latestFullScanSeq = useRef(0);
  const settledFullScanSeq = useRef(0);
  const recheckInFlight = useRef<Partial<Record<LocalHarnessId, number>>>({});
  const pollTimers = useRef<Partial<Record<LocalHarnessId, number>>>({});
  const pollGen = useRef<Partial<Record<LocalHarnessId, number>>>({});

  const stopPoll = useCallback((id: LocalHarnessId) => {
    window.clearTimeout(pollTimers.current[id]);
    delete pollTimers.current[id];
    pollGen.current[id] = (pollGen.current[id] ?? 0) + 1;
  }, []);

  useEffect(() => {
    alive.current = true;
    const pending = pollTimers.current;
    return () => {
      alive.current = false;
      for (const timer of Object.values(pending)) window.clearTimeout(timer);
    };
  }, []);

  const applyProbes = useCallback((seq: number, next: LocalToolProbe[]) => {
    if (seq < appliedSeq.current || seq < latestFullScanSeq.current) return;
    appliedSeq.current = seq;
    setScanFailed(false);
    setProbes(next);
  }, []);

  const runFullScan = useCallback(
    (markRescanned: boolean): Promise<void> => {
      const epoch = epochRef.current;
      const mine = ++startedSeq.current;
      latestFullScanSeq.current = mine;
      setScanning(true);
      return (async () => {
        try {
          const next = await detectLocalTools();
          if (!alive.current || epochRef.current !== epoch) return;
          applyProbes(mine, next);
          if (mine === latestFullScanSeq.current && markRescanned) setRescanned(true);
        } catch {
          // detectLocalTools는 내부에서 실패를 잡지만, 거절돼도 낡은 정상 결과를 유지하지 않고 바쁨을 푼다.
          if (alive.current && epochRef.current === epoch && mine === latestFullScanSeq.current) {
            appliedSeq.current = Math.max(appliedSeq.current, mine);
            setProbes(null);
            setScanFailed(true);
          }
        } finally {
          if (alive.current && epochRef.current === epoch) {
            settledFullScanSeq.current = Math.max(settledFullScanSeq.current, mine);
            if (settledFullScanSeq.current >= latestFullScanSeq.current) {
              setScanning(false);
            }
          }
        }
      })();
    },
    [applyProbes]
  );

  useEffect(() => {
    if (fixture !== null) {
      setProbes(fixture.probes);
      setScanning(fixture.probes === null);
      setScanFailed(false);
      setLoginWatch(fixture.watch ?? {});
      return;
    }
    if (!enabled) {
      epochRef.current += 1;
      appliedSeq.current = 0;
      latestFullScanSeq.current = 0;
      settledFullScanSeq.current = 0;
      recheckInFlight.current = {};
      for (const timer of Object.values(pollTimers.current)) window.clearTimeout(timer);
      pollTimers.current = {};
      setScanning(false);
      setScanFailed(false);
      setRechecking({});
      setLoginWatch({});
      setProbes(null);
      setRescanned(false);
      return;
    }
    void runFullScan(false);
  }, [enabled, fixture, runFullScan]);

  const rescanAll = useCallback(() => {
    if (fixture !== null || !enabled || settledFullScanSeq.current < latestFullScanSeq.current) return;
    void runFullScan(true);
  }, [enabled, fixture, runFullScan]);

  const forceRescanAll = useCallback((): Promise<void> => {
    if (fixture !== null || !enabled) return Promise.resolve();
    return runFullScan(true);
  }, [enabled, fixture, runFullScan]);

  const recheck = useCallback(
    (id: LocalHarnessId) => {
      if (fixture !== null || !enabled) return;
      stopPoll(id);
      setLoginWatch((prev) => ({ ...prev, [id]: IDLE_WATCH }));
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
          // detectLocalTools는 내부에서 실패를 잡지만, 거절돼도 낡은 정상 결과를 유지하지 않고 바쁨을 푼다.
          if (
            alive.current &&
            epochRef.current === epoch &&
            mine >= appliedSeq.current &&
            mine >= latestFullScanSeq.current
          ) {
            appliedSeq.current = mine;
            setProbes(null);
            setScanFailed(true);
          }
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
    [enabled, fixture, applyProbes, stopPoll]
  );

  const startLoginWatch = useCallback(
    (id: LocalHarnessId) => {
      if (fixture !== null || !enabled) return;
      stopPoll(id);
      const epoch = epochRef.current;
      const mine = pollGen.current[id] ?? 0;
      const startedAt = Date.now();
      setLoginWatch((prev) => ({ ...prev, [id]: { polling: true, expired: false } }));

      const tick = async () => {
        const seq = ++startedSeq.current;
        try {
          const next = await detectLocalTools();
          if (!alive.current || epochRef.current !== epoch || pollGen.current[id] !== mine) return;
          applyProbes(seq, next);
          if (next.find((row) => row.id === id)?.auth === "logged_in") {
            setLoginWatch((prev) => ({ ...prev, [id]: IDLE_WATCH }));
            return;
          }
        } catch {
          if (!alive.current || epochRef.current !== epoch || pollGen.current[id] !== mine) return;
        }
        const wait = loginPollNext(Date.now() - startedAt);
        if (wait === "stop") {
          setLoginWatch((prev) => ({ ...prev, [id]: { polling: false, expired: true } }));
          return;
        }
        pollTimers.current[id] = window.setTimeout(() => {
          void tick();
        }, wait);
      };
      void tick();
    },
    [enabled, fixture, applyProbes, stopPoll]
  );

  const pill = useCallback(
    (id: LocalHarnessId): HarnessPill => {
      if (scanning || rechecking[id]) return "checking";
      if (scanFailed && probes === null) return "recheck";
      const found = probes?.find((row) => row.id === id) ?? null;
      return harnessPill(
        found ? { id, installed: found.installed, auth: found.auth } : null,
        loginWatch[id] ?? IDLE_WATCH
      );
    },
    [probes, scanning, scanFailed, rechecking, loginWatch]
  );

  const probeOf = useCallback(
    (id: InstallOnlyToolId): LocalToolProbe | null =>
      probes?.find((row) => row.id === id) ?? null,
    [probes]
  );

  const scanState: ToolsScanState =
    scanning || (probes === null && !scanFailed) ? "scanning" : rescanned ? "rescanned" : "ready";

  return {
    probes,
    scanning,
    rescanned,
    scanState,
    pill,
    probeOf,
    rescanAll,
    forceRescanAll,
    recheck,
    startLoginWatch,
  };
}
