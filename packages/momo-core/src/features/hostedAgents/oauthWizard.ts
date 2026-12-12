import { hostedConnectionListRow } from "./listRow";
import type { HostedAgentConnection } from "./model";

type WizardInput =
  | { oauthAvailable: boolean; method?: "address" | "credential"; creating?: boolean }
  | {
      connection: HostedAgentConnection;
      address?: "copy" | "copied"; // Omit after paste or when reopening from the list.
      nowMs: number;
      previousNowMs?: number;
    };

export function hostedOauthWizard(input: WizardInput) {
  if (!("connection" in input)) {
    if (input.method === "credential") return { step: "credential" } as const;
    if (input.oauthAvailable && input.method === "address") {
      return { step: "name", primary: "getAddress", canGoBack: !input.creating } as const;
    }
    return {
      step: "method", primary: "continue", canGoBack: false,
      methods: input.oauthAvailable ? ["address", "credential"] : ["credential"],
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
    return { step: "finishing", primary: "close", canGoBack: false } as const;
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

export const hostedOauthPoll = { intervalMs: 30_000, maxAttempts: 30 } as const;

export function hostedOauthPollDelay(
  step: ReturnType<typeof hostedOauthWizard>["step"],
  open: boolean,
  visible: boolean,
  attempts: number
) {
  return open && visible && (step === "waiting" || step === "finishing") &&
    attempts < hostedOauthPoll.maxAttempts ? hostedOauthPoll.intervalMs : 0;
}
