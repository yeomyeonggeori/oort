import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost } from "../../runtime/host";
import { decideWebhookAssignee, parseWebhookAssigneeDecision } from "./api";

const WS = "00000000-0000-7000-8000-000000000001";
const INST = "00000000-0000-7000-8000-000000000901";
const OTHER_INST = "00000000-0000-7000-8000-000000000999";
const CH = "00000000-0000-7000-8000-000000000301";
const OTHER_CH = "00000000-0000-7000-8000-000000000302";
const NOMINEE = "00000000-0000-7000-8000-000000000102";
const ADMIN = "00000000-0000-7000-8000-000000000101";

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function stubFetch(...responses: Response[]) {
  const mock = vi.fn();
  for (const res of responses) mock.mockResolvedValueOnce(res);
  vi.stubGlobal("fetch", mock);
  installCoreHost({
    apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test",
    session: {
      getAccessToken: () => "session-ok", getRefreshToken: () => null, getPersistedSession: () => null,
      applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {},
    },
  });
  return mock;
}

afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("decideWebhookAssignee & parseWebhookAssigneeDecision (#7866)", () => {
  it("POST /webhooks/{id}/assignee-decision에 decision 하나만 보내고 옛 경로는 0건이다", async () => {
    const acceptWire = { installationId: INST, channelId: CH, decision: "accept", assigneeMemberId: NOMINEE, assigneeAcceptedAtMs: 1_754_800_000_000, automationPaused: false };
    const declineWire = { installationId: INST, channelId: CH, decision: "decline", assigneeMemberId: ADMIN, automationPaused: true };
    const mock = stubFetch(jsonRes(acceptWire), jsonRes(declineWire));
    expect(parseWebhookAssigneeDecision(await decideWebhookAssignee(WS, INST, "accept"), { installationId: INST, channelId: CH, decision: "accept" })).toEqual(acceptWire);
    expect(parseWebhookAssigneeDecision(await decideWebhookAssignee(WS, INST, "decline"), { installationId: INST, channelId: CH, decision: "decline" })).toEqual(declineWire);
    expect(mock).toHaveBeenCalledTimes(2);
    for (const [idx, expectedDecision] of (["accept", "decline"] as const).entries()) {
      const [url, init] = mock.mock.calls[idx] as [string, RequestInit];
      expect(url).toBe(`https://oort.test/v1/workspaces/${WS}/webhooks/${INST}/assignee-decision`);
      expect(url).not.toMatch(/\/assignee\/(accept|decline)$/);
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({ decision: expectedDecision });
    }
  });

  it("installation이 없는 정상 응답은 통과하고 엉뚱한 주소·채널·결정·멈춤 상태는 실패한다", () => {
    expect(parseWebhookAssigneeDecision({ installationId: INST, channelId: CH, decision: "accept", automationPaused: true }, { installationId: INST, channelId: CH, decision: "accept" }))
      .toEqual({ installationId: INST, channelId: CH, decision: "accept", automationPaused: true });
    for (const wire of [
      { installationId: OTHER_INST, channelId: CH, decision: "accept", automationPaused: false },
      { installationId: INST, channelId: OTHER_CH, decision: "accept", automationPaused: false },
      { installationId: INST, channelId: CH, decision: "decline", automationPaused: true },
      { installationId: INST, channelId: CH, decision: "accept" },
      { installation: { id: INST, channelId: CH } },
    ]) {
      expect(() => parseWebhookAssigneeDecision(wire, { installationId: INST, channelId: CH, decision: "accept" })).toThrow(WireShapeError);
    }
    expect(() => parseWebhookAssigneeDecision({ installationId: INST, channelId: CH, decision: "decline", automationPaused: false }, { installationId: INST, channelId: CH, decision: "decline" })).toThrow(WireShapeError);
  });

  it("403·404·409 거절은 상태와 코드를 ApiError로 보존하고 자동 재전송 0회다", async () => {
    for (const c of [
      { status: 403, code: "assignee_self_decision_required" },
      { status: 403, code: "assignee_not_eligible" },
      { status: 404, code: "not_found" },
      { status: 409, code: "conflict" },
    ]) {
      const mock = stubFetch(jsonRes({ error: { code: c.code, message: "denied" } }, c.status));
      const err = await decideWebhookAssignee(WS, INST, "accept").catch((e: unknown) => e);
      expect(mock).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(c.status);
      expect((err as ApiError).code).toBe(c.code);
    }
  });
});
