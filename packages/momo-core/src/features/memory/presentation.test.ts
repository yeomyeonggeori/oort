import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import {
  memoryIsOff,
  type MemoryDigest,
  type MemoryDigestPage,
  type MemoryReceipt,
  type MemorySettings,
} from "./model";
import {
  CHANNEL_SWITCH_ADMIN_ONLY_REASON,
  WORKSPACE_SWITCH_ADMIN_ONLY_REASON,
  canChangeWorkspaceMemory,
  deriveMissedCard,
  deriveReceiptChip,
  evidenceAccessibleLabel,
  evidenceLabel,
  memoryEligibleRoom,
  memoryWriteErrorMessage,
} from "./presentation";

const CH = "00000000-0000-7000-8000-000000000201";
const OTHER = "00000000-0000-7000-8000-000000000202";

function digest(id: string, fromSeq: number, toSeq: number): MemoryDigest {
  return {
    id,
    channelId: CH,
    level: "window",
    fromSeq,
    toSeq,
    body: `요약 ${id}`,
    sourceCount: 4,
    createdAtMs: 1_800_000_000_000,
    evidence: [{ messageId: `m-${id}`, channelId: CH, seq: toSeq }],
  };
}

function settings(over: Partial<MemorySettings> = {}): MemorySettings {
  return {
    workspace: { enabled: true, paused: false, resetEpoch: 0 },
    channels: [],
    me: { paused: false },
    ...over,
  };
}

function page(over: Partial<MemoryDigestPage> = {}): MemoryDigestPage {
  return { digests: [], afterSeq: 10, ...over };
}

const OFF: Array<[string, Partial<MemorySettings>]> = [
  ["the workspace switch is off", { workspace: { enabled: false, paused: false, resetEpoch: 0 } }],
  ["the workspace is paused", { workspace: { enabled: true, paused: true, resetEpoch: 0 } }],
  ["the channel is excluded, whatever the id's case", { channels: [{ channelId: CH.toUpperCase(), excluded: true, paused: false }] }],
  ["the channel is paused", { channels: [{ channelId: CH, excluded: false, paused: true }] }],
  ["the reader paused their own memory", { me: { paused: true } }],
];

describe("memoryIsOff", () => {
  it.each(OFF)("is off when %s", (_name, over) => {
    expect(memoryIsOff(settings(over), CH)).toBe(true);
  });

  it("reads a channel with no explicit row as on, whatever another channel says", () => {
    expect(memoryIsOff(settings(), CH)).toBe(false);
    expect(memoryIsOff(settings({ channels: [{ channelId: OTHER, excluded: true, paused: true }] }), CH)).toBe(false);
  });
});

describe("deriveMissedCard", () => {
  const card = (over: Partial<Parameters<typeof deriveMissedCard>[0]> = {}) =>
    deriveMissedCard({
      settings: settings(),
      page: page({ digests: [digest("a", 11, 20)], summarizedThroughSeq: 20 }),
      channelId: CH,
      headSeq: 20,
      ...over,
    });

  it.each<[string, Parameters<typeof card>[0]]>([
    ["the settings are loading or failed", { settings: undefined }],
    ["the digests are loading or failed", { page: undefined }],
    ["there is nothing to summarize", { page: page({ summarizedThroughSeq: 20 }) }],
    ["the worker is behind the head", { page: page({ summarizedThroughSeq: 12 }) }],
    ["the worker has not started", { page: page() }],
    ["the only summary has no text", { page: page({ digests: [{ ...digest("a", 11, 20), body: " \n" }] }) }],
    ...OFF.map(([name, over]): [string, Parameters<typeof card>[0]] => [name, { settings: settings(over) }]),
  ])("draws nothing when %s", (_name, over) => {
    expect(card(over)).toBeNull();
  });

  it("orders digests oldest first and says when the newest messages are not covered yet", () => {
    const state = card({ page: page({ digests: [digest("b", 15, 18), digest("a", 11, 14)], summarizedThroughSeq: 18 }) });
    expect(state?.digests.map((row) => row.id)).toEqual(["a", "b"]);
    expect(state?.behindHead).toBe(true);
  });

  it("is not behind when caught up", () => {
    expect(card()).toMatchObject({ digests: [{ id: "a" }], behindHead: false });
  });
});

describe("deriveReceiptChip", () => {
  function receipt(over: Partial<MemoryReceipt> = {}): MemoryReceipt {
    return {
      runId: "r",
      channelId: CH,
      servedCount: 2,
      digestIds: ["a", "b"],
      digests: [digest("a", 1, 2), digest("b", 3, 4)],
      budgetChars: 6000,
      usedChars: 900,
      createdAtMs: 1,
      ...over,
    };
  }

  it("draws no chip when nothing was served or there is no receipt", () => {
    expect(deriveReceiptChip(undefined)).toBeNull();
    expect(deriveReceiptChip(null)).toBeNull();
    expect(deriveReceiptChip(receipt({ servedCount: 0, digests: [] }))).toBeNull();
  });

  it("labels with what was served", () => {
    expect(deriveReceiptChip(receipt())?.label).toBe("기억 2개 참고");
  });

  it("echoes the withheld count only when the API returned it and it is above zero", () => {
    expect(deriveReceiptChip(receipt())?.withheldCount).toBeNull();
    expect(deriveReceiptChip(receipt({ withheldCount: 0 }))?.withheldCount).toBeNull();
    expect(deriveReceiptChip(receipt({ withheldCount: 3 }))?.withheldCount).toBe(3);
  });

  it("counts served items as listed, so only the unreadable remainder is unlisted", () => {
    const model = deriveReceiptChip(
      receipt({
        servedCount: 4,
        items: [
          {
            id: "i1",
            channelId: "c",
            kind: "decision",
            origin: "confirmed",
            body: "큐를 늘려요.",
            validFromMs: 1,
            sourceCount: 2,
          },
        ],
      })
    );
    expect(model?.items).toHaveLength(1);
    expect(model?.unlistedCount).toBe(1);
    expect(model?.usedChars).toBe(receipt().usedChars);
  });

  it("accounts for served items the reader cannot open", () => {
    expect(
      deriveReceiptChip(receipt({ servedCount: 5 }))?.unlistedCount
    ).toBe(3);
    expect(deriveReceiptChip(receipt())?.unlistedCount).toBe(0);
  });
});

describe("memoryWriteErrorMessage", () => {
  it("maps 403 to who may change it, per scope", () => {
    expect(memoryWriteErrorMessage(new ApiError(403, "x"), "workspace")).toBe(
      WORKSPACE_SWITCH_ADMIN_ONLY_REASON
    );
    expect(memoryWriteErrorMessage(new ApiError(403, "x"), "channel")).toBe(
      CHANNEL_SWITCH_ADMIN_ONLY_REASON
    );
  });

  it("maps 400 and 422 to the same retry sentence", () => {
    const a = memoryWriteErrorMessage(new ApiError(400, "x"), "workspace");
    const b = memoryWriteErrorMessage(new ApiError(422, "x"), "workspace");
    expect(a).toBe(b);
    expect(a).toContain("다시 시도");
  });

  it("falls back to a generic sentence with a next step, without echoing the server", () => {
    const text = memoryWriteErrorMessage(new ApiError(500, "SQL exploded"), "me");
    expect(text).not.toContain("SQL");
    expect(text).toContain("다시 시도");
    expect(memoryWriteErrorMessage(new Error("network"), "me")).toBe(text);
  });
});

describe("canChangeWorkspaceMemory", () => {
  it("is owner and admin only", () => {
    expect(canChangeWorkspaceMemory("owner")).toBe(true);
    expect(canChangeWorkspaceMemory("admin")).toBe(true);
    expect(canChangeWorkspaceMemory("member")).toBe(false);
    expect(canChangeWorkspaceMemory("guest")).toBe(false);
    expect(canChangeWorkspaceMemory(undefined)).toBe(false);
  });
});

describe("evidence labels", () => {
  it("the accessible name starts with the visible text (label in name)", () => {
    for (const index of [0, 1, 8]) {
      expect(evidenceAccessibleLabel(index).startsWith(evidenceLabel(index))).toBe(true);
    }
  });

  it("never shows a sequence number as text", () => {
    expect(evidenceLabel(0)).toBe("근거 1");
  });
});

describe("memoryEligibleRoom", () => {
  it("summarizes channels and agent DMs, never person-to-person or unknown-peer DMs", () => {
    expect(memoryEligibleRoom({ kind: "public", peerKind: undefined })).toBe(true);
    expect(memoryEligibleRoom({ kind: "private", peerKind: undefined })).toBe(true);
    expect(memoryEligibleRoom({ kind: "dm", peerKind: "agent" })).toBe(true);
    expect(memoryEligibleRoom({ kind: "dm", peerKind: "human" })).toBe(false);
    expect(memoryEligibleRoom({ kind: "dm", peerKind: undefined })).toBe(false);
  });
});
