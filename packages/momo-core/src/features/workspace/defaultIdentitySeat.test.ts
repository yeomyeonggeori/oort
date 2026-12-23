import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "../../lib/api";
import {
  canCallDefaultIdentity,
  probeDefaultIdentitySeat,
  seatDefaultIdentity,
  seatRefusal,
} from "./defaultIdentitySeat";

const authed = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  authedRequest: authed,
}));

const answer = (body: unknown) => ({ status: 200, json: () => body });
const row = (extra: Partial<RosterMember>) => ({ id: "a", kind: "human", status: "active", ...extra }) as RosterMember;

beforeEach(() => authed.mockReset());

describe("코메토 부르기 (#8164 계약)", () => {
  it("묻기 전에는 confirm을 보내지 않고, 답의 missing만 모자란 것으로 읽는다", async () => {
    authed.mockResolvedValue(answer({ outcome: "adopted", agentMemberId: "x", displayName: "우리 AI", handle: "h", teamKey: "missing" }));
    expect(await seatDefaultIdentity("w", false)).toEqual({ outcome: "adopted", displayName: "우리 AI", keyMissing: true });
    expect(authed.mock.calls[0]).toEqual(["/v1/workspaces/w/default-identity", { method: "POST", body: "{}" }]);
    authed.mockResolvedValue(answer({ outcome: "returned", agentMemberId: "x", displayName: "코메토", handle: "h", teamKey: "unknown" }));
    expect((await seatDefaultIdentity("w", true)).keyMissing).toBe(false);
    expect(authed.mock.calls[1]?.[1]).toEqual({ method: "POST", body: '{"confirm":true}' });
  });

  it("다시 부를지 묻는 것은 409 둘뿐이다", () => {
    const kind = (status: number, code?: string) => seatRefusal(new ApiError(status, "x", code)).kind;
    expect(kind(409, "default_identity_stopped")).toBe("ask");
    expect(kind(409, "default_identity_removed")).toBe("ask");
    for (const code of ["default_identity_suspended", "default_identity_banned", "team_agent_archived", "default_identity_handle_taken", undefined]) {
      expect(kind(409, code), code).toBe("refused");
    }
    expect(kind(403, "default_identity_stopped")).toBe("refused");
    expect(kind(404)).toBe("absent");
    expect(seatRefusal(new TypeError("Failed to fetch"))).toMatchObject({ kind: "refused", retry: true });
  });

  it("GET 405만 길이 있다는 뜻이다. 답이 없으면 던진다", async () => {
    for (const [status, present] of [[405, true], [404, false], [403, false], [500, false]] as const) {
      authed.mockRejectedValueOnce(new ApiError(status, "x"));
      expect(await probeDefaultIdentitySeat("w"), String(status)).toBe(present);
    }
    authed.mockResolvedValueOnce(answer({}));
    expect(await probeDefaultIdentitySeat("w")).toBe(false);
    authed.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(probeDefaultIdentitySeat("w")).rejects.toThrow();
  });

  it("소유자 · 관리자이고 아직 코메토가 없을 때만 부를 수 있다", () => {
    for (const [role, can] of [["owner", true], ["admin", true], ["member", false], ["guest", false]] as const) {
      expect(canCallDefaultIdentity([row({ role })], "A"), role).toBe(can);
    }
    expect(canCallDefaultIdentity([row({ role: "owner" }), row({ id: "c", kind: "agent", defaultIdentity: true })], "a")).toBe(false);
    expect(canCallDefaultIdentity([], "a")).toBe(false);
  });
});
