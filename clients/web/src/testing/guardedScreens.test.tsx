// @vitest-environment jsdom
import { createRef } from "react";
import { MemoryRouter } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { createDeferred, makeFakeSecret, runPermissionLossScenario, selfMember } from "@momo/core/testkit";
import { AccountQueryProvider } from "@/app/AccountQueryProvider";
import { queryClientFor } from "@/app/queryClient";
import { ChannelGithubDialog } from "@/features/github/ChannelGithubDialog";
import { overview } from "@/features/github/githubTestKit";
import { EventSubscriptionSection } from "@/features/settings/EventSubscriptionSection";
import { useExternalReads } from "@/features/aiHub/useAiHubOverview";
import { useOnboardingCallReadiness } from "@/features/welcome/useOnboardingCallReadiness";
import { useMailbox } from "@/features/inbox/useMailbox";

const api = vi.hoisted(() => ({
  create: vi.fn(), probe: vi.fn(), account: "1:A", workspace: "a", github: vi.fn(), events: vi.fn(), devices: vi.fn(), inbox: vi.fn(),
}));
vi.mock("@/app/accountData", () => ({}));
vi.mock("@/app/queryClient", async importOriginal => ({
  ...await importOriginal<typeof import("@/app/queryClient")>(),
  currentAccountKey: () => api.account,
}));
vi.mock("@/app/session", () => ({
  useSession: () => ({
    workspaceId: api.workspace,
    session: { member: selfMember({ workspaceId: api.workspace }) },
  }),
}));
vi.mock("@momo/core/features/github/api", async importOriginal => ({
  ...await importOriginal<typeof import("@momo/core/features/github/api")>(),
  fetchGithubOverview: api.github,
}));
vi.mock("@momo/core/features/settings/eventSubscriptions", async importOriginal => ({
  ...await importOriginal<typeof import("@momo/core/features/settings/eventSubscriptions")>(),
  listEventSubscriptions: api.events,
  createEventSubscription: api.create,
}));
vi.mock("@momo/core/features/auth/deviceKeys", async importOriginal => ({
  ...await importOriginal<typeof import("@momo/core/features/auth/deviceKeys")>(),
  listDeviceKeys: api.devices,
  fetchHumanControlSignatureRequired: async () => true,
}));
vi.mock("@momo/core/lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("@momo/core/lib/api")>(),
  fetchInbox: (ws: string, query: { limit: number }) => query.limit === 1 ? api.probe(ws) : api.inbox(ws),
  fetchWorkHosts: async () => [],
  listChannels: async () => [],
  listPlugins: async () => ({ plugins: [] }),
}));
vi.mock("@/features/hostedAgents/hostedCredentialScope", () => ({
  hostedListQuery: (ws: string) => ({ queryKey: ["hosted", ws], queryFn: async () => [] }),
}));
vi.mock("@/features/settings/webhookCredentialScope", () => ({
  webhookListQuery: (ws: string) => ({ queryKey: ["webhooks", ws], queryFn: async () => [] }),
}));
vi.mock("@/features/workspace/useWorkspace", async importOriginal => ({
  ...await importOriginal<typeof import("@/features/workspace/useWorkspace")>(),
  useChannels: () => ({ groups: { channels: [], dms: [] } }),
  useDirectory: () => ({ directory: undefined }),
  useReadStates: () => ({ byChannel: new Map(), dataUpdatedAt: 0 }),
}));
vi.mock("@/features/inbox/useInbox", () => ({
  useNeedsAction: () => ({ items: [], updatedAtMs: 0 }),
  useMentionMessages: () => ({ results: { messages: [] } }),
  useFeedContext: () => ({}),
}));

function Readiness() {
  const { deviceKeys } = useOnboardingCallReadiness({
    workspaceId: api.workspace, selfId: "self", desktop: true, enabled: true,
    isAdmin: false, pollingHosts: false, offline: false,
  });
  return <span>{deviceKeys?.length}</span>;
}

function External() {
  const { outgoing } = useExternalReads().input;
  return <span>{outgoing.state === "ok" ? outgoing.value : outgoing.state}</span>;
}

function Inbox() {
  const mailbox = useMailbox();
  return <span>{mailbox.serverUnreadCount}</span>;
}

const row = {
  id: "event", workspaceId: "a", url: "https://events.example.org", enabled: true,
  eventKinds: ["mention"], createdAtMs: 1, updatedAtMs: 1, deliveryFailureCount: 0,
};

afterEach(() => {
  cleanup();
  api.workspace = "a";
  api.account = "1:A";
  queryClientFor(1, "A").clear();
  queryClientFor(2, "B").clear();
  vi.resetAllMocks();
});

it.each([
  {
    name: "channel GitHub", read: api.github, answer: overview(), key: ["github", "overview", "a"],
    view: () => <ChannelGithubDialog workspaceId={api.workspace} open onOpenChange={() => {}}
      channel={{ id: "c", workspaceId: api.workspace, kind: "public", name: "c", muted: false }}
      channelTitle="c" opener={createRef()} />,
    visible: () => !!screen.queryByTestId("github-subscribe-form"),
  },
  {
    name: "event subscriptions", read: api.events, answer: [row], key: ["settings", "event-subscriptions", "a"],
    view: () => <EventSubscriptionSection workspaceId={api.workspace} offline={false} />,
    visible: () => !!screen.queryByTestId("event-subscription-list"),
  },
  {
    name: "AI overview", read: api.events, answer: [row], key: ["settings", "event-subscriptions", "a"],
    view: () => <External />, visible: () => !!screen.queryByText("1"),
  },
  {
    name: "onboarding", read: api.devices, answer: [{ id: "key" }], key: ["settings", "device-keys", "a"],
    view: () => <Readiness />, visible: () => !!screen.queryByText("1"),
  },
  {
    name: "inbox", read: api.inbox, answer: { items: [], unreadCount: 7, nextCursor: null }, key: ["inbox", "a"],
    view: () => <Inbox />, visible: () => !!screen.queryByText("7"),
  },
])("$name drops old answers on denial, workspace change and account return", async ({ name, read, answer, key, view, visible }) => {
  const client = queryClientFor(1, "A");
  client.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  const tree = () => (
    <AccountQueryProvider><MemoryRouter>{view()}</MemoryRouter></AccountQueryProvider>
  );
  const refresh = () => client.refetchQueries({ queryKey: key });
  read.mockResolvedValue(answer);
  const mounted = render(tree());
  const late = createDeferred<unknown>();
  await runPermissionLossScenario(403, async status => {
    if (status === 200) {
      await act(async () => {});
    } else {
      if (status === 403) {
        read.mockReturnValueOnce(late.promise);
        act(() => { void refresh(); });
      }
      read.mockRejectedValueOnce(new ApiError(status, "failed"));
      await act(async () => { await refresh(); });
      if (status === 500) await act(async () => { late.resolve(answer); });
    }
    return visible();
  });
  expect(read).toHaveBeenCalledTimes(4);
  if (name === "event subscriptions") expect(screen.queryByTestId("operator-notice")).not.toBeNull();
  if (name === "AI overview") expect(screen.queryByText("denied")).not.toBeNull();
  await act(async () => { await refresh(); });
  expect(visible()).toBe(true);

  const old = createDeferred<unknown>();
  const fresh = createDeferred<unknown>();
  read.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  act(() => { void refresh(); });
  api.workspace = "b";
  await act(async () => { mounted.rerender(tree()); });
  expect(visible()).toBe(false);
  await act(async () => { old.resolve(answer); });
  expect(visible()).toBe(false);
  await act(async () => { fresh.resolve(answer); });
  expect(visible()).toBe(true);

  // The first account's client survives in a resting slot. Its still-fresh
  // cache and pending request must both stay hidden when it returns.
  const resting = createDeferred<unknown>();
  read.mockReturnValueOnce(resting.promise);
  act(() => { void client.refetchQueries({ type: "active" }); });
  for (const slot of ["2:B", "1:A"]) {
    const next = createDeferred<unknown>();
    read.mockReturnValueOnce(next.promise);
    api.account = slot;
    await act(async () => { mounted.rerender(tree()); });
    expect(visible()).toBe(false);
    if (slot === "1:A") {
      await act(async () => { resting.resolve(answer); });
      expect(visible()).toBe(false);
    }
    await act(async () => { next.resolve(answer); });
    expect(visible()).toBe(true);
  }
});

const eventKey = ["settings", "event-subscriptions", "a"];

it.each([false, true])("AI overview checks an unguarded cache after A → B → A (switch: %s)", async switched => {
  // Start with a new slot client in each case. Clearing slot 1 also purges its guards.
  const slot = switched ? 3 : 4;
  const client = queryClientFor(slot, "A");
  client.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  api.account = `${slot}:A`;
  const tree = (open = false) => <AccountQueryProvider>{open && <External />}</AccountQueryProvider>;
  const view = render(tree());
  client.setQueryData(eventKey, [row]);
  if (switched) {
    api.account = "2:B";
    view.rerender(tree());
    api.account = `${slot}:A`;
    view.rerender(tree());
  }
  expect(queryClientFor(slot, "A")).toBe(client);
  expect(client.getQueryData(eventKey)).toEqual([row]);
  const fresh = createDeferred<typeof row[]>();
  api.events.mockReturnValueOnce(fresh.promise);
  await act(async () => { view.rerender(tree(true)); });
  if (switched) {
    expect(screen.queryByText("1")).toBeNull();
    expect(screen.getByText("loading")).toBeTruthy();
    expect(client.getQueryData(eventKey)).toBeUndefined();
    expect(api.events).toHaveBeenCalledTimes(1);
    await act(async () => { fresh.resolve([]); });
    expect(screen.getByText("0")).toBeTruthy();
  } else {
    expect(screen.getByText("1")).toBeTruthy();
    expect(api.events).not.toHaveBeenCalled();
  }
});

it.each([401, 403, 404])("an unscoped %i removes data from the cache and an unguarded screen", async status => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  function Unguarded() {
    const { data } = useQuery<typeof row[]>({ queryKey: eventKey, queryFn: api.events, enabled: false });
    return <span>{data?.[0]?.id ?? "empty"}</span>;
  }
  api.events.mockResolvedValue([row]);
  render(<QueryClientProvider client={client}><External /><Unguarded /></QueryClientProvider>);
  expect(await screen.findByText(row.id)).toBeTruthy();
  expect(client.getQueryData(eventKey)).toEqual([row]);
  api.events.mockRejectedValueOnce(new ApiError(status, "blocked"));
  await act(async () => { await client.refetchQueries({ queryKey: eventKey }); });
  expect(client.getQueryData(eventKey)).toBeUndefined();
  expect(await screen.findByText("empty")).toBeTruthy();
  expect(screen.queryByText(row.id)).toBeNull();
});

it("one denied mailbox filter hides active and dormant pages until their own fresh reads", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const page = { items: [], unreadCount: 7, nextCursor: "more" };
  const dormant = ["inbox", "a", "mention"];
  client.setQueryData(dormant, { pages: [page], pageParams: [undefined] });
  api.inbox.mockResolvedValue(page);
  function Tabs() {
    const all = useMailbox();
    const reply = useMailbox("reply");
    return <span>{[all, reply].map(box => box.serverUnreadCount ?? "hidden").join("/")}</span>;
  }
  render(<QueryClientProvider client={client}><Tabs /></QueryClientProvider>);
  await act(async () => {});
  expect(screen.queryByText("7/7")).not.toBeNull();
  const old = createDeferred<typeof page>();
  api.inbox.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new ApiError(403, "blocked"));
  const refresh = (tab: string) => client.refetchQueries({ queryKey: ["inbox", "a", tab] });
  act(() => { void refresh("reply"); });
  await act(async () => { await refresh("all"); old.resolve(page); });
  expect(screen.queryByText("hidden/hidden")).not.toBeNull();
  expect(client.getQueryData(dormant)).toBeUndefined();
  await act(async () => { await refresh("all"); });
  expect(screen.queryByText("7/hidden")).not.toBeNull();
  await act(async () => { await refresh("reply"); });
  expect(screen.queryByText("7/7")).not.toBeNull();
  client.clear();
});

it("a denied inbox probe drops pages even when they are still fresh", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const page = { items: [], unreadCount: 7, nextCursor: null };
  api.inbox.mockResolvedValue(page);
  render(<QueryClientProvider client={client}><Inbox /></QueryClientProvider>);
  const probe = () => client.refetchQueries({ queryKey: ["inbox-surface"] });
  await runPermissionLossScenario(403, async status => {
    if (status === 200) {
      await act(async () => {});
    } else {
      api.probe.mockRejectedValueOnce(new ApiError(status, "failed"));
      await act(async () => { await probe(); });
    }
    return !!screen.queryByText("7");
  });
  const fresh = createDeferred<typeof page>();
  api.inbox.mockReturnValueOnce(fresh.promise);
  await act(async () => { await probe(); });
  expect(screen.queryByText("7")).toBeNull();
  await act(async () => { fresh.resolve(page); });
  expect(screen.queryByText("7")).not.toBeNull();
  client.clear();
});

it("event subscriptions discard the one-time secret even when denial and recovery are batched", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const secret = makeFakeSecret("event");
  api.events.mockResolvedValue([row]);
  api.create.mockResolvedValue({ eventSubscription: row, secret, signatureVersion: "v1", algorithm: "test" });
  const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  try {
    render(
      <QueryClientProvider client={client}>
        <EventSubscriptionSection workspaceId="a" offline={false} />
      </QueryClientProvider>
    );
    await act(async () => {});
    fireEvent.change(screen.getByTestId("event-subscription-url-input"), { target: { value: row.url } });
    fireEvent.click(screen.getAllByRole("checkbox")[0]!);
    fireEvent.submit(screen.getByTestId("event-subscription-create-form"));
    await act(async () => {});
    expect(screen.getByTestId("event-subscription-secret").textContent?.includes(secret)).toBe(true);
    api.events.mockRejectedValueOnce(new ApiError(403, "blocked"));
    await act(async () => {
      await client.refetchQueries();
      await client.refetchQueries();
    });
    expect(screen.queryByTestId("event-subscription-list")).not.toBeNull();
    expect(screen.queryByTestId("event-subscription-secret")).toBeNull();
  } finally {
    if (scroll) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scroll);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});
