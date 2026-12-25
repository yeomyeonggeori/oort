import { authedResponse } from "../../lib/api";
import type { AppRunBatch, AppRunsAnswer } from "./model";

/** 보내는 칸의 전부(ADR-0238 D3). 하나씩 적는다: 저장된 줄을 펼치면 나중에 더한 칸이 조용히 따라 나간다. */
export function appRunsBody({ batch, lines }: AppRunBatch) {
  return {
    batch,
    lines: lines.map((line) => ({
      day: line.day,
      surface: line.surface,
      app_version: line.appVersion,
      build: line.build,
      sessions: line.sessions,
      crashed: line.crashed,
      ended_unknown: line.endedUnknown,
      screen_lost: line.screenLost,
    })),
  };
}

/**
 * `POST /v1/app-runs`. 답의 뜻은 `afterAnswer` 가 정한다. 제한 시간은 공용 15초다: 서버는 DB를 10초 기다린 뒤 503을 주고,
 * 그보다 먼저 끊으면 그 답을 못 받는다.
 */
export async function sendAppRuns(pending: AppRunBatch, signal?: AbortSignal): Promise<AppRunsAnswer> {
  try {
    return await authedResponse("/v1/app-runs", {
      method: "POST",
      body: JSON.stringify(appRunsBody(pending)),
      ...(signal ? { signal } : {}),
    });
  } catch {
    // 끊김 · 제한 시간 · 도중에 멈춤. 답이 없으면 셌는지 모르니 묶음은 그대로 남는다.
    return { status: null };
  }
}
