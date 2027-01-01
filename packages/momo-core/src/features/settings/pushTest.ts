import { ApiError } from "../../lib/api";
import { arrayField, record, str } from "../../lib/wire";
import { settingsRequest } from "./api";

// =============================================================================
// 시험 알림 (ADR-0206 D11, #4341 · #4342). 정말 오는지 눌러 본다.
//
//   POST …/notification-diagnostics/test  →  {testId}    폰으로 한 통을 줄에 세운다(1분에 셋까지)
//   GET  …/notification-diagnostics       →  lastTest    그 한 통이 어떻게 됐는지
//
// 서버의 `sent` 는 Apple 이 받았다는 뜻이지 폰에 떴다는 뜻이 아니다. 폰은 자기가 받은 것을 스스로 보고 말하고, 웹은 「보냈어요」까지만 말한다.
// =============================================================================

/** `unavailable`: 이 서버 · 이 계정에는 시험 알림이 없다 — 줄을 그리지 않는다. `busy`: 1분에 셋을 넘었다. */
export type PushTestOutcome = "sent" | "failed" | "busy" | "unavailable";

const POLL_MS = 1_000;
/** 서버는 30초가 지나면 `stalled` 라고 답한다. 그 답까지 기다리고 그만둔다. */
const GIVE_UP_MS = 35_000;

type TestState = "waiting" | "sent" | "failed";

const STATE_OF: Readonly<Record<string, TestState>> = {
  queued: "waiting",
  sent: "sent",
  stalled: "failed",
  failed: "failed",
  relay_outdated: "failed",
};

const diagnosticsPath = (workspaceId: string) =>
  `/v1/workspaces/${encodeURIComponent(workspaceId)}/notification-diagnostics`;

/** 내가 보낸 그 한 통의 지금. 다른 기기에서 보낸 시험이 마지막이면 아직 모른다. */
function testStateFromWire(value: unknown, testId: string): TestState {
  const last = record(record(value)?.lastTest);
  if (last === null || str(last, "id")?.toLowerCase() !== testId.toLowerCase()) return "waiting";
  return STATE_OF[str(last, "status") ?? ""] ?? "waiting";
}

function refusal(error: unknown): PushTestOutcome {
  if (!(error instanceof ApiError)) return "failed";
  if (error.status === 429) return "busy";
  return hidesPushTest(error) ? "unavailable" : "failed";
}

/** 줄을 그리지 않을 답인가: 길이 없는 옛 서버(404 · 405)와 이 계정에 닫힌 길(403). */
export function hidesPushTest(error: unknown): boolean {
  return error instanceof ApiError && [403, 404, 405].includes(error.status);
}

/** 이 서버에 시험 알림이 있는가. 줄을 그리기 전에 한 번 묻는다. */
export async function readPushTestOffered(workspaceId: string): Promise<boolean> {
  try {
    return arrayField(await settingsRequest<unknown>(diagnosticsPath(workspaceId)), "blockers") !== null;
  } catch (error) {
    if (hidesPushTest(error)) return false;
    throw error;
  }
}

/** 한 통을 보내고 서버가 보낸 것을 확인할 때까지 기다린다. `stopped` 가 참이 되면 그만 묻는다. */
export async function runPushTest(
  workspaceId: string,
  wait: (ms: number) => Promise<void>,
  stopped: () => boolean = () => false
): Promise<PushTestOutcome> {
  let testId: string | undefined;
  try {
    testId = str(
      await settingsRequest<unknown>(`${diagnosticsPath(workspaceId)}/test`, { method: "POST" }),
      "testId"
    );
  } catch (error) {
    return refusal(error);
  }
  if (testId === undefined) return "failed";
  for (let waited = 0; waited < GIVE_UP_MS && !stopped(); waited += POLL_MS) {
    await wait(POLL_MS);
    try {
      const state = testStateFromWire(await settingsRequest<unknown>(diagnosticsPath(workspaceId)), testId);
      if (state !== "waiting") return state;
    } catch {
      // 한 번 못 읽은 것은 안 온 것이 아니다. 다음에 다시 묻는다.
    }
  }
  return "failed";
}
