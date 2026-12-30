import type { MessageService } from "../../i18n/types";
import { agentWakeFromWire, type AgentWake } from "../../lib/api";
import { num, record } from "../../lib/wire";
import { livenessView, localizedSpan } from "../agents/liveness";
import { hostedStatusDetail, type HostedAgentConnection } from "./model";

// 연결을 관리하는 사람에게만 오는 신호의 사실(ADR-0162 증보 22 WK9). 첫 묶음에 실리지 않게 `liveness` · `model`과 따로 둔다: 그 둘은
// 로그인 화면이 기다리는 덩어리에 있다.

/** `lastLookAtMs`는 비서의 스크립트가 신호 주소를 마지막으로 본 때다. 멤버가 읽는 답에는 없다. */
export interface ManagedWake extends AgentWake {
  lastLookAtMs?: number;
}

/** 연결 하나 보기의 `connection`에서 읽는다. 거절된 호출(`error`)은 까닭을 말하는 상태라 먼저이고, 그때는 없다. */
export function managedWakeFromWire(connection: unknown): ManagedWake | undefined {
  const liveness = record(record(connection)?.liveness);
  const wake = liveness?.state === "error" ? undefined : agentWakeFromWire(liveness?.wake);
  const lastLookAtMs = num(liveness?.wake, "lastLookAtMs");
  return wake && { ...wake, ...(lastLookAtMs === undefined ? {} : { lastLookAtMs }) };
}

const DAY_MS = 86_400_000;

/**
 * 연결의 상태 문장. 부를 때만 오는 비서면 신호를 보고 있는지와 마지막으로 본 때를 말하고, 그 밖에는 지금 문장 그대로다.
 */
export function hostedManagedDetail(
  { connection, wake }: { connection: HostedAgentConnection; wake?: ManagedWake },
  nowMs: number,
  formatMessage: MessageService["formatMessage"]
): string {
  if (connection.status !== "active" || wake === undefined) return hostedStatusDetail(connection);
  const look = wake.lastLookAtMs;
  const unseen = wake.state === "quiet" && look !== undefined && nowMs - look > DAY_MS;
  const said = unseen
    ? formatMessage("directory.look.unseen")
    : livenessView({ state: "quiet", wake }, nowMs, formatMessage).meaning;
  if (look === undefined) return said;
  const span = localizedSpan(look, nowMs, formatMessage);
  return `${said} · ${
    span === undefined ? formatMessage("directory.look.lastNow") : formatMessage("directory.look.lastAgo", { span })
  }`;
}
