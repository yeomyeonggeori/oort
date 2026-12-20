import type { PlainMessageKey } from "../../i18n";
import {
  hostedConnectionMethod,
  type HostedConnectionMethod,
  hostedStatusDetail,
  hostedStatusTone,
  type HostedAgentConnection,
  type HostedConnectionStatus,
} from "./model";
import { record } from "../../lib/wire";

export function hostedOAuthAvailable(wire: unknown): boolean {
  return record(wire)?.["oauthAvailable"] === true;
}

const methodKeys = {
  credential: "hostedAgents.listChip.methodCredential",
  address: "hostedAgents.listChip.methodAddress",
  unknown: "hostedAgents.listChip.methodUnknown",
} as const satisfies Record<HostedConnectionMethod, PlainMessageKey>;

const statusKeys = {
  pairing_pending: "hostedAgents.listChip.statusPending",
  detected: "hostedAgents.listChip.statusDetected",
  active: "hostedAgents.listChip.statusActive",
  expired: "hostedAgents.listChip.statusExpired",
  cleanup_pending: "hostedAgents.listChip.statusCleanupPending",
  disconnected: "hostedAgents.listChip.statusDisconnected",
} as const satisfies Record<HostedConnectionStatus, PlainMessageKey>;

// ADR-0162 OA1 / P1. Only a pending OAuth row has a consent deadline.
export function hostedConnectionListRow(connection: HostedAgentConnection, nowMs: number) {
  const method = hostedConnectionMethod(connection.authMode);
  const { authorizationExpiresAtMs, createdAtMs } = connection;
  const deadline = method === "address" && connection.status === "pairing_pending"
    ? {
        expiresAtMs: authorizationExpiresAtMs ?? createdAtMs + 15 * 60_000,
        estimated: authorizationExpiresAtMs === undefined,
      }
    : null;
  const status = deadline && nowMs >= deadline.expiresAtMs ? "expired" : connection.status;
  const metaKey: PlainMessageKey | null = method === "address" && status === "expired"
    ? "hostedAgents.listChip.expiredMeta"
    : deadline ? "hostedAgents.listChip.pendingMeta" : null;
  return {
    method,
    methodKey: methodKeys[method],
    methodTone: "neutral",
    status,
    statusKey: statusKeys[status],
    statusTone: hostedStatusTone(status),
    metaKey,
    metaDetail: method === "credential" && status === "expired" ? hostedStatusDetail(connection) : null,
    deadline,
  } as const;
}
