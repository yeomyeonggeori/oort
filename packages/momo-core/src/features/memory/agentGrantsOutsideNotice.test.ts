import { describe, expect, it } from "vitest";
import {
  AGENT_TEAM_MEMORY_OUTSIDE_NOTICE_KEYS,
  agentTeamMemoryOutsideNoticeKind,
} from "./agentGrantsCopyKeys";

type Input = Parameters<typeof agentTeamMemoryOutsideNoticeKind>[0];

const owner = { id: "m1", displayName: "지민" };

// 조건(실행 자리 × 분류 × 분류 상태 × 주인) → 안내 종류 → 문장 키. 조사 문서 6절 표.
const TABLE: ReadonlyArray<{
  name: string;
  grant: Input;
  kind: ReturnType<typeof agentTeamMemoryOutsideNoticeKind>;
  key: string | null;
}> = [
  {
    name: "개인 + 외부 연결 + 개인 확정",
    grant: {
      executionPlace: "external_connection",
      classification: "personal",
      classificationStatus: "classified",
      owner,
    },
    kind: "personal_external",
    key: "memoryGrantsAdmin.confirm.outsideOwnerOnly",
  },
  {
    name: "개인 + 주인 컴퓨터",
    grant: {
      executionPlace: "local_machine",
      classification: "personal",
      classificationStatus: "classified",
      owner,
    },
    kind: "personal_local",
    key: "memoryGrantsAdmin.confirm.outsideLocalLater",
  },
  {
    name: "팀 + 외부 연결 + 팀 확정",
    grant: {
      executionPlace: "external_connection",
      classification: "team",
      classificationStatus: "classified",
    },
    kind: "team_external",
    key: "memoryGrantsAdmin.confirm.outsideTeam",
  },
  {
    name: "개인용·팀용 미확인 + 외부 연결 + 주인 있음",
    grant: {
      executionPlace: "external_connection",
      classificationStatus: "pending",
      owner,
    },
    kind: "unconfirmed_external",
    key: "memoryGrantsAdmin.confirm.outsideUnconfirmed",
  },
  {
    name: "개인용·팀용 미확인 + 외부 연결 + 주인 없음",
    grant: { executionPlace: "external_connection", classificationStatus: "pending" },
    kind: "unconfirmed_external",
    key: "memoryGrantsAdmin.confirm.outsideUnconfirmed",
  },
  {
    name: "확정인데 분류 값 누락(닫는 쪽)",
    grant: { executionPlace: "external_connection", classificationStatus: "classified", owner },
    kind: "unconfirmed_external",
    key: "memoryGrantsAdmin.confirm.outsideUnconfirmed",
  },
  {
    name: "분류 값은 있으나 확정 아님(닫는 쪽)",
    grant: {
      executionPlace: "external_connection",
      classification: "team",
      classificationStatus: "pending",
    },
    kind: "unconfirmed_external",
    key: "memoryGrantsAdmin.confirm.outsideUnconfirmed",
  },
  {
    name: "주인 컴퓨터인데 주인 표시 없음(닫는 쪽)",
    grant: {
      executionPlace: "local_machine",
      classification: "personal",
      classificationStatus: "classified",
    },
    kind: "unconfirmed_external",
    key: "memoryGrantsAdmin.confirm.outsideUnconfirmed",
  },
  ...(["same_server", "shared_runner", "dedicated_runner"] as const).map((place) => ({
    name: `서버 안(${place})은 서버 밖 안내 없음`,
    grant: {
      executionPlace: place,
      classification: "personal",
      classificationStatus: "classified",
      owner,
    } as Input,
    kind: null,
    key: null,
  })),
];

describe("agentTeamMemoryOutsideNoticeKind", () => {
  it.each(TABLE)("$name", ({ grant, kind, key }) => {
    const actual = agentTeamMemoryOutsideNoticeKind(grant);
    expect(actual).toBe(kind);
    if (actual !== null) expect(AGENT_TEAM_MEMORY_OUTSIDE_NOTICE_KEYS[actual]).toBe(key);
  });
});
