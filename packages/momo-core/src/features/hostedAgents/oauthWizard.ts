import { hostedConnectionListRow } from "./listRow";
import type { HostedAgentConnection } from "./model";

/** 승인 코드의 수명(ADR-0162 증보 21 DP9). 승인만 받고 이 안에 상대가 코드를 바꾸지 않으면 그 연결은 더 쓸 길이 없다. */
export const HOSTED_OAUTH_CODE_MS = 10 * 60_000;

/** 승인은 받았지만 코드의 시간이 지났다. 서버는 상태를 `detected`로 남겨 두므로 때로만 안다. */
export function hostedOauthCodeLapsed(connection: HostedAgentConnection, nowMs: number): boolean {
  return connection.status === "detected" && nowMs >= connection.updatedAtMs + HOSTED_OAUTH_CODE_MS;
}

type WizardInput =
  | {
      oauthAvailable: boolean;
      method?: "address" | "credential";
      creating?: boolean;
      /** X-1b: the server's answer is still being read. X-1d: reading it failed (credential stays open). */
      check?: "reading" | "failed";
    }
  | {
      connection: HostedAgentConnection;
      address?: "copy" | "copied"; // Omit after paste or when reopening from the list.
      nowMs: number;
      previousNowMs?: number;
    };

export function hostedOauthWizard(input: WizardInput) {
  if (!("connection" in input)) {
    if (input.method === "credential") return { step: "credential" } as const;
    const check = input.oauthAvailable ? "ready" : input.check ?? "ready";
    if (input.oauthAvailable && input.method === "address") {
      return { step: "name", primary: "getAddress", canGoBack: !input.creating } as const;
    }
    // X-1b has nothing to pick yet; X-1d keeps the credential path open whatever failed.
    return {
      step: "method", primary: "continue", canGoBack: false, check,
      canContinue: check !== "reading",
      methods: check === "reading" ? [] : input.oauthAvailable ? ["address", "credential"] : ["credential"],
    } as const;
  }

  const { connection, address } = input;
  // Carry nowMs forward for this connection so clock rollback cannot reopen it.
  const nowMs = Math.max(connection.createdAtMs, input.nowMs, input.previousNowMs ?? 0);
  const { method, status, deadline } = hostedConnectionListRow(connection, nowMs);
  if (method !== "address" || status === "cleanup_pending" || status === "disconnected") {
    return { step: "unavailable", primary: "close", canGoBack: false } as const;
  }
  if (status === "active") {
    return {
      step: "connected", primary: connection.approvedChannelIds.length ? "openChannel" : "close",
      canGoBack: false,
    } as const;
  }
  if (status === "detected") {
    return { step: "finishing", primary: "close", canGoBack: false, lapsed: hostedOauthCodeLapsed(connection, nowMs) } as const;
  }
  const remainingMs = deadline ? Math.max(0, deadline.expiresAtMs - nowMs) : 0;
  const total = Math.ceil(remainingMs / 1000);
  const time = {
    nowMs, deadline, minutes: Math.floor(total / 60), seconds: total % 60,
    soon: remainingMs > 0 && remainingMs < 120_000,
  };
  if (status === "expired") {
    return { ...time, step: "expired", primary: "restart", canGoBack: false } as const;
  }
  if (address) {
    return {
      ...time, step: "address", primary: address === "copied" ? "pasted" : "copy",
      canGoBack: false,
    } as const;
  }
  return { ...time, step: "waiting", primary: "check", canGoBack: false } as const;
}

// Same cadence as the credential wizard's single-connection poll. There is no attempt cap:
// "waiting" exists only before the consent deadline (the wizard answers "expired" after it), so
// the deadline is the cap. "finishing" has no deadline, like the credential wizard's wait.
export const hostedOauthPoll = { intervalMs: 5_000 } as const;

export function hostedOauthPollDelay(
  step: ReturnType<typeof hostedOauthWizard>["step"],
  open: boolean,
  visible: boolean,
  /** 주소 장이 곧 기다리는 장인 흐름(닷츠). 「붙여 넣었어요」를 누르지 않아도 상대가 들어온 것을 안다. */
  onAddress = false
) {
  // 닷츠의 「들어왔어요」가 서 있는 동안 상대가 연결을 풀 수 있다. 그 말을 남겨 두지 않으려고 계속 묻는다.
  return open && visible && (step === "waiting" || step === "finishing" || (onAddress && (step === "address" || step === "connected")))
    ? hostedOauthPoll.intervalMs
    : 0;
}
