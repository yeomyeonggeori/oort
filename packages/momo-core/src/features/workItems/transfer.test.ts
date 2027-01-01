import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import type { WorkItem } from "./model";
import {
  capTransferTitle, changedInPreview, checkTransferTitle, confirmTransfer, keptBeside, listKeptWork, pickAll, pickBlock, pickedOf, previewTransfer, togglePick, TransferConflict,
  transferConfirmation, transferPreviewFromWire, transferStand, transferWords, TRANSFER_MAX, type KeptWork, type TransferPreview,
} from "./transfer";

// 채널의 업무를 프로젝트로 옮기기(#8080, ADR-0236 증보 2027-01-01). 요청의 꼴은 openapi 그대로다.
const response = vi.hoisted(() => vi.fn());
const once = vi.hoisted(() => vi.fn());
const request = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (orig) => ({ ...(await orig<object>()), authedResponse: response, authedResponseOnce: once, authedRequest: request }));

const ME = "AAAA";
const item = (number: number, o: Partial<WorkItem> = {}): WorkItem => ({
  id: `w${number}`, number, title: `T${number}`, homeChannelId: "c1", status: "planned", assigneeMemberId: "aaaa", doerMemberId: null,
  requestedByMemberId: ME, onBehalfOfMemberId: ME, createdAtMs: 0, closedAtMs: null, pendingHandoff: false, participants: [],
  dots: { inProgress: false, approvalRequested: false }, ...o,
});
const wireItem = (number: number, o: object = {}) => ({ number, title: `T${number}`, titleRequired: false, description: null, dueDate: null, links: [], assigneeMemberId: ME, textVersion: `v${number}`, ...o });
const wire = (items: object[], o: object = {}) => ({ items, isPrivate: false, newViewers: [], newViewerCount: 0, ...o });
const answer = (status: number, body: unknown) => ({ status, ok: status < 300, json: () => body, jsonOrNull: () => body });
const body = (door = response) => JSON.parse(door.mock.lastCall![1].body as string) as Record<string, unknown>;

beforeEach(() => {
  for (const door of [response, once, request]) door.mockReset();
  installCoreHost({ apiBase: () => "", absoluteApiBase: () => "", buildMode: () => "test", session: { getPersistedSession: () => null } as unknown as SessionPort });
});
afterEach(() => resetCoreHost());

describe("고르기", () => {
  it("담당이거나 공간의 관리자이고 열린 채널 업무만 고른다", () => {
    const stand = (o: Partial<WorkItem>, role: "member" | "admin" | "guest" | undefined = "member") => transferStand(item(1, o), ME, role);
    expect(stand({})).toBe("ready");
    expect(stand({ assigneeMemberId: "bbbb" })).toBe("notAllowed");
    expect(stand({ assigneeMemberId: "bbbb" }, "admin")).toBe("ready");
    expect(stand({}, "guest")).toBe("notAllowed");
    expect(stand({ assigneeMemberId: null }, "admin")).toBe("unassigned");
    expect(stand({ pendingHandoff: true })).toBe("handoff");
    for (const o of [{ status: "done" }, { status: "cancelled" }, { projectId: "p" }, { homeChannelId: null }, { proposal: true }] as Partial<WorkItem>[]) expect(stand(o)).toBe("none");
  });

  it("다른 채널은 함께 고를 수 없다. 채널 ID의 글자 크기는 다른 채널이 아니다", () => {
    const rows = [item(1), item(2, { homeChannelId: "c2" }), item(3, { homeChannelId: "C1" })];
    expect(pickBlock(rows[1]!, [rows[0]!])).toBe("otherChannel");
    expect(togglePick(rows, [1], 2)).toEqual([1]);
    expect(togglePick(rows, [1], 3)).toEqual([1, 3]);
    expect(togglePick(rows, [1, 3], 1)).toEqual([3]);
    expect(pickAll(rows, [])).toEqual([1, 3]);
    expect(pickAll(rows, [2])).toEqual([2]);
  });

  it("51번째는 더해지지 않고, 가득 차도 고른 것은 풀린다", () => {
    const rows = Array.from({ length: 60 }, (_, i) => item(i + 1));
    const full = pickAll(rows, []);
    expect(full).toHaveLength(TRANSFER_MAX);
    expect(TRANSFER_MAX).toBe(50);
    expect(pickBlock(rows[50]!, pickedOf(rows, full))).toBe("full");
    expect(togglePick(rows, full, 51)).toEqual(full);
    expect(togglePick(rows, full, 50)).toHaveLength(49);
  });

  it("그 사이 사라진 줄은 고른 것에서 빠지고, 번호순으로 보낸다", () => {
    expect(pickedOf([item(3), item(1)], [3, 2, 1]).map((i) => i.number)).toEqual([1, 3]);
  });
});

describe("미리 보기와 확정", () => {
  const target = { channelId: "c1", projectId: "p1" };

  it("미리 보기는 네 칸만 보낸다", async () => {
    response.mockResolvedValue(answer(200, wire([wireItem(12), wireItem(19)])));
    const seen = await previewTransfer("ws", { ...target, numbers: [12, 19] });
    expect(response.mock.lastCall![0]).toBe("/v1/workspaces/ws/work-items/transfer");
    expect(body()).toEqual({ preview: true, channelId: "c1", projectId: "p1", numbers: [12, 19] });
    expect(seen.items.map((i) => i.number)).toEqual([12, 19]);
  });

  it("확정은 본 것을 그대로 돌려주고, 제목은 지워진 것에만 싣는다", async () => {
    const seen = transferPreviewFromWire(wire([
      wireItem(12, { dueDate: "2027-01-08", links: [{ id: "l1", url: "https://example.org/" }] }), wireItem(19, { title: null, titleRequired: true }),
    ], { newViewers: [{ id: "m1", name: "Person A" }], newViewerCount: 1 }), [19, 12]);
    const made = transferConfirmation(target, seen, new Map([[12, "다른 제목"], [19, "  새 제목 "]]), true);
    once.mockResolvedValue(answer(200, { movedNumbers: [12, 19] }));
    expect(await confirmTransfer("ws", made!)).toEqual([12, 19]);
    expect(response).not.toHaveBeenCalled();
    expect(body(once)).toEqual({
      preview: false, channelId: "c1", projectId: "p1", keepInChannel: true, newViewerIds: ["m1"],
      items: [{ number: 12, textVersion: "v12", dueDate: "2027-01-08", linkIds: ["l1"] }, { number: 19, textVersion: "v19", dueDate: null, linkIds: [], title: "새 제목" }],
    });
  });

  it("적어야 할 제목이 하나라도 비었거나 200자를 넘으면 보낼 것이 없다", () => {
    const seen = transferPreviewFromWire(wire([wireItem(1, { title: null, titleRequired: true }), wireItem(2, { title: null, titleRequired: true })]), [1, 2]);
    const made = (one: string, two: string) => transferConfirmation(target, seen, new Map([[1, one], [2, two]]), true);
    expect(made("가", "")).toBeNull();
    expect(made("가", "   ")).toBeNull();
    expect(made("가", "나".repeat(201))).toBeNull();
    expect(made("가", "😀".repeat(200))).not.toBeNull();
  });

  // 서버의 `checked_title`: 앞뒤 빈칸을 걷고, 제어 · 서식 · 보이지 않는 글자가 하나라도 있으면 400, 코드 포인트로 1~200자.
  it("새 제목은 서버가 거절하는 글자를 걷고 코드 포인트로 센다", () => {
    expect(checkTransferTitle("안내문\u200b 다듬기\u202e\u0007")).toBe("안내문 다듬기");
    for (const unseen of ["\u200b", " \u2060 ", "\ufe0f", "\u3164"]) expect(checkTransferTitle(unseen)).toBeNull();
    expect(checkTransferTitle("😀".repeat(101))).toBe("😀".repeat(101));
    expect(checkTransferTitle("😀".repeat(201))).toBeNull();
    expect(capTransferTitle("😀".repeat(201))).toBe("😀".repeat(200));
    // 상한 안에서는 적은 그대로 둔다. 치는 중인 빈칸이 사라지지 않게.
    expect(capTransferTitle("한 칸 ")).toBe("한 칸 ");
  });

  it("다 읽지 못한 답으로는 확인을 받지 않는다", () => {
    const broken: [unknown, number[]][] = [
      [wire([wireItem(1)]), [1, 2]], [wire([wireItem(1), wireItem(3)]), [1, 2]], [wire([wireItem(1, { textVersion: undefined })]), [1]],
      [wire([wireItem(1, { title: null })]), [1]], [wire([wireItem(1)], { newViewerCount: 2 }), [1]], [wire([wireItem(1)], { isPrivate: undefined }), [1]],
    ];
    for (const [value, numbers] of broken) expect(() => transferPreviewFromWire(value, numbers)).toThrow();
  });

  it("409의 까닭마다 번호와 할 일을 말한다", async () => {
    const say = async (errors: unknown) => {
      response.mockResolvedValue(answer(409, { errors }));
      return transferWords(await previewTransfer("ws", { ...target, numbers: [19] }).catch((e: unknown) => e), false);
    };
    const keys = { closed: "closed", handoff_pending: "handoffPending", assignee_missing: "assigneeMissing", already_transferred: "alreadyMoved", destination_changed: "movedElsewhere", confirmation_changed: "itemChanged" };
    for (const [reason, key] of Object.entries(keys)) expect(await say([{ number: 19, reason }])).toEqual({ key: `workItems.transfer.${key}`, values: { number: "19" } });
    expect(await say([{ number: 19, reason: "no_first_stage" }])).toEqual({ key: "workItems.transfer.noFirstStage" });
    expect(await say([{ number: 19, reason: "viewers_changed" }])).toEqual({ key: "workItems.transfer.viewersChanged" });
    for (const odd of [[{ number: 19, reason: "lunch" }], []]) expect(await say(odd)).toEqual({ key: "workItems.transfer.changed" });
  });

  it("까닭 없는 409는 서버가 바빴던 것이라 달라졌다고 말하지 않는다", async () => {
    response.mockResolvedValue(answer(409, { error: { code: "work_item_lock_conflict", message: "busy" } }));
    const busy = await previewTransfer("ws", { ...target, numbers: [1] }).catch((e: unknown) => e);
    expect(busy).not.toBeInstanceOf(TransferConflict);
    expect([transferWords(busy, true), transferWords(busy, false)]).toEqual([{ key: "workItems.transfer.failed" }, { key: "workItems.transfer.previewFailed" }]);
  });

  it("403과 404, 그리고 답을 못 받은 확정은 저마다 다른 말이다", async () => {
    const words = (error: unknown, sent: boolean) => transferWords(error, sent).key.replace("workItems.transfer.", "");
    response.mockResolvedValue(answer(403, {}));
    const refused = await previewTransfer("ws", { ...target, numbers: [1] }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).not.toBeInstanceOf(TransferConflict);
    expect([words(refused, false), words(new ApiError(404, ""), true), words(new ApiError(400, ""), true), words(new ApiError(503, ""), true), words(new Error("net"), true), words(new Error("net"), false)])
      .toEqual(["forbidden", "notFound", "failed", "unsure", "unsure", "previewFailed"]);
  });

  it("다시 읽어 달라진 번호는 판 · 기한 · 링크로 가린다", () => {
    const was: TransferPreview = transferPreviewFromWire(wire([1, 2, 3, 4].map((n) => wireItem(n))), [1, 2, 3, 4]);
    const now = transferPreviewFromWire(wire([wireItem(1), wireItem(2, { textVersion: "x" }), wireItem(3, { dueDate: "2027-01-02" }), wireItem(4, { links: [{ id: "l", url: "u" }] })]), [1, 2, 3, 4]);
    expect(changedInPreview(was, now)).toEqual([2, 3, 4]);
  });
});

describe("채널에 남긴 줄", () => {
  const line = (number: number, o: Partial<KeptWork> = {}): KeptWork => ({ number, title: `K${number}`, status: "planned", channelId: "c1", ...o });

  it("쪽을 끝까지 잇고, 모르는 상태의 줄만 버린다", async () => {
    request.mockResolvedValueOnce({ json: () => ({ items: [{ number: 9, title: "a", status: "inProgress" }, { number: 8, title: "b", status: "lunch" }], nextCursor: 8 }) })
      .mockResolvedValueOnce({ json: () => ({ items: [{ number: 3, title: "c", status: "cancelled" }], nextCursor: null }) });
    expect(await listKeptWork("ws", "c1")).toEqual([line(9, { title: "a", status: "inProgress" }), line(3, { title: "c", status: "cancelled" })]);
    expect(request.mock.calls.map((c) => c[0] as string)).toEqual(["/v1/workspaces/ws/channels/c1/transferred-work-items", "/v1/workspaces/ws/channels/c1/transferred-work-items?cursor=8"]);
  });

  it("2,500줄이 넘어도 끝까지 읽는다", async () => {
    request.mockImplementation((path: string) => {
      const from = Number(new URLSearchParams(path.split("?")[1]).get("cursor") ?? 2601);
      const items = Array.from({ length: Math.min(50, from - 1) }, (_, i) => ({ number: from - 1 - i, title: "a", status: "planned" }));
      return Promise.resolve({ json: () => ({ items, nextCursor: from - 50 > 1 ? from - 50 : null }) });
    });
    const lines = await listKeptWork("ws", "c1");
    expect([lines!.length, lines!.at(-1)!.number]).toEqual([2600, 1]);
  });

  it("채널이 많으면 여섯씩 묻고 모두 읽는다", async () => {
    let now = 0, most = 0;
    request.mockImplementation(async () => {
      most = Math.max(most, (now += 1));
      await new Promise((r) => setTimeout(r, 1));
      now -= 1;
      return { json: () => ({ items: [], nextCursor: null }) };
    });
    const read = await Promise.all(Array.from({ length: 30 }, (_, i) => listKeptWork("ws", `c${i}`)));
    expect([read.length, request.mock.calls.length, most]).toEqual([30, 30, 6]);
  });

  it("길이 없는 서버와 읽을 수 없는 채널은 null이고, 잠깐의 실패는 실패다", async () => {
    for (const status of [401, 403, 404]) {
      request.mockRejectedValueOnce(new ApiError(status, ""));
      expect(await listKeptWork("ws", "c1")).toBeNull();
    }
    request.mockRejectedValueOnce(new ApiError(503, ""));
    await expect(listKeptWork("ws", "c1")).rejects.toThrow();
  });

  it("같은 번호는 한 번만 서고, 다 읽지 않은 목록보다 작은 번호는 기다린다", () => {
    const kept = [line(9), line(7), line(5), line(2)];
    const numbers = (lines: KeptWork[]) => lines.map((l) => l.number);
    expect(numbers(keptBeside(kept, [8, 7], true))).toEqual([9, 5, 2]);
    expect(numbers(keptBeside(kept, [8, 4], false))).toEqual([9, 7, 5]);
    expect(numbers(keptBeside(kept, [], false))).toEqual([]);
    expect(numbers(keptBeside(kept, [], true, [9]))).toEqual([7, 5, 2]);
  });
});
