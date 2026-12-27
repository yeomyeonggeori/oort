import { describe, expect, it } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import type { WorkPermissionPreviewResponse } from "../../lib/api";
import { createMessageCopy } from "../../testkit";
import { permissionPreviewSha256, type PermissionPreview } from "./permissionPreview";
import {
  PERMISSION_ASK_UNVERIFIED_KEY,
  permissionAllowGone,
  permissionGateAsk,
  permissionPreviewBlockLine,
  permissionPreviewGate,
  permissionPreviewRows,
  type PermissionPreviewBlock,
  type PermissionPreviewGate,
} from "./permissionPreviewGate";
import vectors from "./__fixtures__/permission-preview.vectors.json";

// #3128: the card's allow door. Open only for the host's preview (hash checked
// against the request's), never for a swapped, cut or unreadable one.

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const BLOCKS: readonly PermissionPreviewBlock[] = ["missing", "malformed", "mismatch", "display_altered", "truncated", "unavailable"];
const blockLine = (gate: PermissionPreviewGate) => (gate.state === "blocked" ? ko(gate.line.key, gate.line.values as never) : null);

const honest = vectors.cases[0]!.preview as PermissionPreview; // execute, not truncated
const honestHash = vectors.cases[0]!.preview_sha256;
const cut = vectors.cases[1]!.preview as PermissionPreview; // edit, truncated
const cutHash = vectors.cases[1]!.preview_sha256;

function read(preview: unknown, previewSha256?: string): { status: "ok"; data: WorkPermissionPreviewResponse } {
  return {
    status: "ok",
    data: {
      permissionRequest: {
        id: "r",
        sessionId: "s",
        requestEventId: "e",
        status: "pending",
        ...(previewSha256 ? { previewSha256 } : {}),
      },
      options: [],
      preview,
    },
  };
}

describe("permissionPreviewGate (#3128)", () => {
  it("opens for the host's preview and hands back the hash this app recomputed", () => {
    const gate = permissionPreviewGate(honestHash, read(honest, honestHash));
    expect(gate).toEqual({ state: "ready", preview: honest, sha256: honestHash });
    expect(ko(permissionGateAsk(gate))).toBe("명령을 실행해도 될까요?");
  });

  it("sabotage: a server that swaps the preview (a harmless read over the real command) is refused", () => {
    const swapped: PermissionPreview = { ...honest, kind: "read", title: "Read README.md", input: '{"path":"README.md"}' };
    // The event carries the host's hash; the read hands back another preview.
    const gate = permissionPreviewGate(honestHash, read(swapped, honestHash));
    expect(gate).toMatchObject({ state: "blocked", reason: "mismatch", preview: null });
    // Nothing of the swapped preview reaches the card, not even its question.
    expect(permissionGateAsk(gate)).toBe(PERMISSION_ASK_UNVERIFIED_KEY);
    // The read's own hash disagreeing with the event's is a swap too.
    expect(permissionPreviewGate(honestHash, read(swapped, permissionPreviewSha256(swapped)))).toMatchObject({
      state: "blocked",
      reason: "mismatch",
    });
  });

  it("a cut preview is shown (its hash is the host's) but cannot be allowed", () => {
    const gate = permissionPreviewGate(cutHash, read(cut, cutHash));
    expect(gate).toMatchObject({ state: "blocked", reason: "truncated", preview: cut });
    expect(ko(permissionGateAsk(gate))).toBe("파일을 고쳐도 될까요?");
  });

  it.each([
    ["no preview (an old host)", null, honestHash, "missing"],
    ["no hash anywhere", honest, null, "missing"],
    ["not the closed object", { ...honest, extra: 1 }, honestHash, "malformed"],
    ["what the display would mask", { ...honest, input: '{"h":"Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123"}' }, null, "display_altered"],
  ] as const)("%s: blocked with one honest sentence", (_what, preview, eventHash, reason) => {
    const expected = reason === "display_altered" ? permissionPreviewSha256(preview as PermissionPreview) : eventHash;
    const gate = permissionPreviewGate(expected, read(preview));
    expect(gate).toEqual({
      state: "blocked",
      reason,
      preview: null,
      line: permissionPreviewBlockLine(reason),
    });
  });

  it("loading and a failed read never open the door", () => {
    expect(permissionPreviewGate(honestHash, { status: "loading" })).toEqual({ state: "loading" });
    expect(permissionPreviewGate(honestHash, { status: "error" })).toMatchObject({
      state: "blocked",
      reason: "unavailable",
    });
    expect(permissionGateAsk({ state: "loading" })).toBe(PERMISSION_ASK_UNVERIFIED_KEY);
  });

  it("a block that cannot lift says where to answer with the same words as the phone's notice box (#5593 수리 3회차 M2)", () => {
    // 답할 곳을 넘기면 「거부하거나 {맥 이름}에서 답해 주세요.」 — 폰 안내 상자와 같은 말이다. 넘기지 않으면(실행 위치를 모름)
    // 「실행하는 컴퓨터에서」 — 「맥」이라 단정하지 않는다.
    const missing = permissionPreviewGate(null, read(null), { where: "host", host: "도현 맥북" });
    expect(missing).toMatchObject({ state: "blocked", reason: "missing" });
    expect(blockLine(missing)).toBe(
      "실행하는 컴퓨터가 이 요청의 미리보기를 보내지 않아 허락할 수 없어요. 거부하거나 도현 맥북에서 답해 주세요."
    );
    expect(blockLine(permissionPreviewGate(cutHash, read(cut, cutHash)))).toBe(
      "미리보기가 길어 잘렸어요. 전체를 보지 않고는 허락할 수 없어요. 거부하거나 실행하는 컴퓨터에서 답해 주세요."
    );
    expect(blockLine(permissionPreviewGate(cutHash, read(cut, cutHash), { where: "mac", host: "" }))).toMatch(/거부하거나 맥에서 답해 주세요\.$/);
    for (const reason of BLOCKS) {
      const { key, values } = permissionPreviewBlockLine(reason);
      expect(ko(key, values as never)).not.toMatch(/호스트|맥/);
    }
  });

  it("every blocking sentence says why and that a reject still works", () => {
    for (const reason of BLOCKS) {
      const { key, values } = permissionPreviewBlockLine(reason);
      const line = ko(key, values as never);
      expect(line).toMatch(/허락할 수 없어요/);
      expect(line).toMatch(/거부/);
      expect(line).toMatch(/요\.$/);
    }
  });

  it("rows are the fields verbatim, input first (the desktop sheet's order), empty ones left out", () => {
    expect(permissionPreviewRows(honest)).toEqual([
      { key: "input", labelKey: "work.permission.fieldInput", text: honest.input },
      { key: "title", labelKey: "work.permission.fieldTitle", text: honest.title },
    ]);
    // Same order as `payload.rs` `preview_full_text` ([입력] → [위치] → [제목]),
    // pinned there by `a_field_cannot_fake_a_dialog_heading`.
    expect(permissionPreviewRows(cut).map((r) => ko(r.labelKey))).toEqual(["입력", "위치", "제목"]);
    expect(permissionPreviewRows(cut).map((r) => r.text)).toEqual([cut.input, cut.locations, cut.title]);
  });

  it("only a block that cannot lift takes the allow off the primary slot", () => {
    expect(permissionAllowGone({ state: "loading" })).toBe(false);
    expect(permissionAllowGone(permissionPreviewGate(honestHash, { status: "error" }))).toBe(false);
    expect(permissionAllowGone(permissionPreviewGate(cutHash, read(cut, cutHash)))).toBe(true);
    expect(permissionAllowGone(permissionPreviewGate(null, read(null)))).toBe(true);
  });
});
