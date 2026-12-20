// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { hostedSeatRequestsQueryKey } from "@momo/core/features/hostedAgents/api";
import type { HostedSeatSendResult } from "@momo/core/features/hostedAgents/seatRequest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SeatRequestDialog } from "./SeatRequestDialog";
import { useOwnHostedSeatRequests } from "./seatRequests";

// #7184 (시안 E-1a4): 요청 창. 서버는 엔진 트랙에만 있어 코어의 두 함수를 목으로 바꾼다(runtime-unverified).
const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-4000-8000-0000000000a1";
const CONN = "00000000-0000-4000-8000-0000000000c1";
const [CH_A, CH_B, DM] = ["0000000a", "0000000b", "000000dd"].map((s) => `00000000-0000-4000-8000-0000${s}`);
const api = vi.hoisted(() => ({ list: vi.fn(), send: vi.fn(), own: vi.fn() }));
vi.mock("@momo/core/features/hostedAgents/api", async (orig) => ({
  ...(await orig<typeof import("@momo/core/features/hostedAgents/api")>()),
  listHostedConnections: api.list,
  requestHostedAgentSeat: api.send,
  listOwnHostedAgentSeatRequests: api.own,
}));
vi.mock("@/features/workspace/useWorkspace", async (orig) => ({
  ...(await orig<typeof import("@/features/workspace/useWorkspace")>()),
  useDirectory: () => ({ directory: makeDirectory([]) }),
  useChannels: () => ({ isPending: false, groups: { dms: [], channels: [
    { id: CH_A, name: "general", kind: "public" }, { id: CH_B, name: "design", kind: "private" }, { id: DM, kind: "dm" },
  ] } }),
}));

const session = { session: { member: { id: ME, workspaceId: WS } }, workspaceId: WS } as unknown as SessionContextValue;
const row = (id: string, agentMemberId: string, status: string, createdAtMs: number) => ({
  id, agentMemberId, status, authMode: "oauth", audience: "/v1/mcp/agent-port", approvedChannelIds: [], approvedScopes: [], createdAtMs, updatedAtMs: createdAtMs,
});
// 다른 에이전트의 연결이 앞에 선다 — 보내기는 에이전트 → 연결 찾기를 거쳐야 CONN 을 쓴다.
const connections = (status = "active") => ({ connections: [row(CONN, AGENT, status, 1), row("00000000-0000-4000-8000-0000000000c2", "00000000-0000-4000-8000-0000000000a2", "active", 2)] });
const sent: HostedSeatSendResult = { kind: "sent", seatRequestId: "s1", channelId: CH_A };
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
let root: Root | null = null;
let client = new QueryClient();
const onSent = vi.fn();
const changes: boolean[] = [];

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  api.list.mockReset().mockResolvedValue(connections());
  api.send.mockReset().mockResolvedValue(sent);
  onSent.mockReset();
  changes.length = 0;
  client = new QueryClient();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function Harness({ channelId }: { channelId: string }) {
  const [open, setOpen] = useState(false);
  return (<>
    <button type="button" data-testid="opener" onClick={() => setOpen(true)}>open</button>
    <SeatRequestDialog open={open} onOpenChange={(next) => { changes.push(next); setOpen(next); }}
      agent={{ memberId: AGENT, name: "Helper" }} channelId={channelId} onSent={onSent} />
  </>);
}

async function open(channelId = CH_B) {
  if (root === null) root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root!.render(<QueryClientProvider client={client}><SessionProvider value={session}><Harness channelId={channelId} /></SessionProvider></QueryClientProvider>));
  q("opener")!.focus();
  act(() => q("opener")!.click());
  // 첫 읽기는 무거운 묶음 안에서 한 틱을 넘길 수 있다 — 불러오는 중이 걷힐 때까지(상한 20틱) 기다린다.
  for (let i = 0; i < 20 && (i === 0 || q("seat-request-loading")); i += 1) await flush();
}
const radio = (id: string) => document.getElementById(`seat-request-channel-${id}`) as HTMLInputElement | null;
const press = async (id: string) => { act(() => q(id)!.click()); await flush(); };

describe("채널에 추가 요청 창 (#7184)", () => {
  it("E-1a4: 연 채널이 맨 위에 골라져 있고 DM은 없다, 바꾼 채널 · 그 에이전트의 연결로 한 번 보낸다", async () => {
    await open();
    expect(q("seat-request")?.textContent).toContain("Request to add Helper to a channel?");
    const rows = [...document.querySelectorAll("[data-testid=seat-request-channel-row]")].map((r) => r.textContent);
    expect(rows).toEqual(["#designThis is the channel you were viewing.", "#general"]);
    expect(radio(CH_B)?.checked).toBe(true);
    expect(radio(DM)).toBeNull();
    act(() => radio(CH_A)!.click());
    await press("seat-request-send");
    expect(api.send.mock.calls).toEqual([[WS, CONN, CH_A]]);
  });

  it.each<HostedSeatSendResult>([sent, { kind: "alreadyPending", seatRequestId: "s1", channelId: CH_B }])(
    "%o 는 성공 — 창이 닫히고 콜백이 결과를 받고, 내 요청 읽기를 무효화하고, 초점은 연 자리로", async (result) => {
      api.send.mockResolvedValue(result);
      const invalidate = vi.spyOn(client, "invalidateQueries");
      await open();
      await press("seat-request-send");
      expect(onSent.mock.calls).toEqual([[result]]);
      expect(changes).toEqual([false]);
      expect(invalidate).toHaveBeenCalledWith({ queryKey: hostedSeatRequestsQueryKey(WS, ME, CONN) });
      await flush();
      await flush();
      expect(q("seat-request")).toBeNull();
      expect(document.activeElement).toBe(q("opener"));
    });

  it.each(["unavailable", "conflict", "failed"] as const)("%s 는 창 안 한 줄, 같은 단추로 다시 보내면 닫힌다", async (kind) => {
    api.send.mockResolvedValueOnce({ kind });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await open();
    await press("seat-request-send");
    expect(q("seat-request-failed")?.dataset.kind).toBe(kind);
    expect(q("seat-request-failed")?.textContent).toContain("Couldn’t send the request.");
    expect(onSent).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(changes).toEqual([]);
    await press("seat-request-send");
    expect(api.send).toHaveBeenCalledTimes(2);
    expect(onSent.mock.calls).toEqual([[sent]]);
  });

  it("보내는 동안: 두 번 눌러도 요청 하나, 단추는 「보내는 중」, Esc로 닫히지 않는다", async () => {
    let settle: (r: HostedSeatSendResult) => void = () => {};
    api.send.mockImplementation(() => new Promise((r) => { settle = r; }));
    await open();
    act(() => { q("seat-request-send")!.click(); q("seat-request-send")!.click(); });
    await flush();
    expect(api.send).toHaveBeenCalledTimes(1);
    expect(q("seat-request-send")?.textContent).toBe("Sending");
    expect(q("seat-request-send")?.hasAttribute("data-busy")).toBe(true);
    act(() => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); });
    expect(changes).toEqual([]);
    await act(async () => settle(sent));
    await flush();
    expect(changes).toEqual([false]);
  });

  it("다시 열면 새로 시작한다: 앞서 고른 채널 · 실패 줄이 남지 않고, 새로 받은 채널이 골라진다", async () => {
    api.send.mockResolvedValueOnce({ kind: "conflict" });
    await open(CH_B);
    act(() => radio(CH_A)!.click());
    await press("seat-request-send");
    expect(q("seat-request-failed")).not.toBeNull();
    await press("seat-request-cancel");
    await open(CH_B);
    expect([radio(CH_A)?.checked, radio(CH_B)?.checked, q("seat-request-failed")]).toEqual([false, true, null]);
    await press("seat-request-cancel");
    await open(CH_A);
    expect(radio(CH_A)?.checked).toBe(true);
    await press("seat-request-send");
    expect(api.send.mock.calls.at(-1)).toEqual([WS, CONN, CH_A]);
  });

  it("음성 대조: DM · 내가 들지 않은 채널로 열면 아무것도 골라져 있지 않고 보내지 않는다", async () => {
    await open(DM);
    expect([CH_A, CH_B].map((id) => radio(id)?.checked)).toEqual([false, false]);
    expect(q("seat-request-send")?.getAttribute("aria-disabled")).toBe("true");
    await press("seat-request-send");
    expect(api.send).not.toHaveBeenCalled();
  });

  it("불러오는 중 · 연결 읽기 실패(다시 시도) · 보낼 수 없는 연결에서는 보내지 않는다", async () => {
    api.list.mockReturnValueOnce(new Promise(() => {}));
    await open();
    expect(q("seat-request-loading")?.getAttribute("role")).toBe("status");
    act(() => root?.unmount());
    root = null;
    api.list.mockRejectedValueOnce(new Error("403")).mockResolvedValueOnce(connections("pairing_pending"));
    client = new QueryClient();
    await open();
    expect(q("seat-request-unreadable")?.textContent).toContain("Couldn’t load your agents.");
    act(() => q("seat-request-unreadable")!.querySelector("button")!.click());
    await flush();
    expect(api.list).toHaveBeenCalledTimes(3);
    expect(q("seat-request-unreadable")).not.toBeNull();
    await press("seat-request-send");
    expect(api.send).not.toHaveBeenCalled();
  });

  it("내 요청 읽기는 코어 key 에 그 연결의 결과를 둔다", async () => {
    api.own.mockResolvedValue({ kind: "ok", requests: [] });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}><SessionProvider value={session}>{children}</SessionProvider></QueryClientProvider>);
    const { result } = renderHook(() => useOwnHostedSeatRequests(CONN), { wrapper });
    // 정해진 한 틱이 아니라 결과가 올 때까지 기다린다 — CI 부하에서는 한 틱 안에 쿼리가 끝나지 않는다(#7253).
    await waitFor(() => expect(result.current.data).toEqual({ kind: "ok", requests: [] }));
    expect(api.own.mock.calls).toEqual([[WS, CONN]]);
    expect(client.getQueryData(hostedSeatRequestsQueryKey(WS, ME, CONN))).toEqual({ kind: "ok", requests: [] });
  });
});
