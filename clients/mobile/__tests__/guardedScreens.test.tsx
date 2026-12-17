import React from 'react';
import {act, cleanup, render} from '@testing-library/react-native';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {ApiError, fetchInbox, fetchRoster} from '@momo/core/lib/api';
import {hostedSeatRequestsQueryKey, listHostedConnections, listOwnHostedAgentSeatRequests} from '@momo/core/features/hostedAgents/api';
import {fetchIncomingAddresses} from '@momo/core/features/webhooks/readonlyApi';
import {createDeferred, member, runPermissionLossScenario, selfMember} from '@momo/core/testkit';
import {SessionProvider, useSession} from '../src/session/useSession';
import {useHostedConnections, useOwnHostedSeatRequests} from '../src/features/hostedAgents/queries';
import {useMailbox} from '../src/features/inbox/useMailbox';
import {useIncomingAddresses, useExternalWebhooksAccess} from '../src/features/webhooks/queries';
import {useDirectory} from '../src/features/workspace/queries';

jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  fetchInbox: jest.fn(),
  fetchRoster: jest.fn(),
  listChannels: async () => [],
  fetchReadStates: async () => [],
}));
jest.mock('@momo/core/features/webhooks/readonlyApi', () => ({
  fetchIncomingAddresses: jest.fn(),
}));
jest.mock('@momo/core/features/hostedAgents/api', () => ({
  ...jest.requireActual('@momo/core/features/hostedAgents/api'),
  listHostedConnections: jest.fn(),
  listOwnHostedAgentSeatRequests: jest.fn(),
}));
jest.mock('../src/features/inbox/useInbox', () => ({
  useNeedsAction: () => ({items: [], updatedAtMs: 0}),
  useMentionMessages: () => ({results: {messages: []}}),
  useFeedContext: () => ({}),
}));

const roster = [member({id: 'a', role: 'owner'}), member({id: 'b', role: 'owner'})];
const hosted = {connections: [{
  id: 'connection', agentMemberId: 'agent', status: 'active', authMode: 'oauth',
  approvedChannelIds: [], approvedScopes: [], audience: 'team', createdAtMs: 1, updatedAtMs: 1,
}]};
const inbox = {items: [], nextCursor: null, teamMemoryNotices: [{id: 'notice'}]};

afterEach(() => {
  cleanup();
  jest.resetAllMocks();
});

function useWebhook() {
  const {workspaceId, member: viewer} = useSession();
  const {allowed} = useExternalWebhooksAccess(workspaceId, viewer);
  return useIncomingAddresses(workspaceId, viewer.id, allowed).data?.length;
}

const screens = [
  {name: 'roster', read: fetchRoster, answer: roster, useValue: () => useDirectory(useSession().workspaceId).data?.length, count: 2},
  {name: 'webhooks', read: fetchIncomingAddresses, answer: [{id: 'address'}], useValue: useWebhook, count: 1},
  {name: 'hosted', read: listHostedConnections, answer: hosted, useValue: () => useHostedConnections(useSession().workspaceId).data?.length, count: 1},
  {name: 'inbox', read: fetchInbox, answer: inbox, useValue: () => useMailbox(true).teamMemoryNotices.length, count: 1},
];

describe.each(screens)('$name', ({name, read, answer, useValue, count}) => {
  it.each(['id', 'workspaceId'])('locks through 403 and 500, drops late data and resets on %s', async field => {
    const client = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity, gcTime: 0}}});
    const requested = jest.fn().mockResolvedValue(answer);
    jest.mocked(fetchRoster).mockResolvedValue(roster);
    if (name === 'inbox') {
      jest.mocked(fetchInbox).mockImplementation((_ws, options) =>
        options?.limit === 1 ? Promise.resolve({items: [], nextCursor: null, unreadCount: 0}) : requested(),
      );
    } else {
      (read as jest.Mock).mockImplementation(requested);
    }
    let visible: number | undefined;
    function Screen() {
      visible = useValue();
      return null;
    }
    const tree = (value: string) => (
      <QueryClientProvider client={client}>
        <SessionProvider member={selfMember({id: 'a', workspaceId: 'ws', [field]: value})}>
          <Screen />
        </SessionProvider>
      </QueryClientProvider>
    );
    const view = render(tree('a'));
    const late = createDeferred<unknown>();
    await runPermissionLossScenario(403, async status => {
      if (status === 200) {
        await act(async () => {});
        expect(visible).toBe(count);
      } else {
        if (status === 403) {
          requested.mockReturnValueOnce(late.promise);
          act(() => { void client.refetchQueries(); });
        }
        requested.mockRejectedValue(new ApiError(status, 'failed'));
        await act(async () => { await client.refetchQueries(); });
        if (status === 500) await act(async () => { late.resolve(answer); });
      }
      return (visible ?? 0) > 0;
    });
    expect(requested.mock.calls.length).toBeGreaterThanOrEqual(4);

    requested.mockResolvedValue(answer);
    await act(async () => { await client.refetchQueries(); });
    expect(visible).toBe(count);
    const old = createDeferred<unknown>();
    const fresh = createDeferred<unknown>();
    requested.mockReturnValueOnce(old.promise).mockReturnValue(fresh.promise);
    act(() => { void client.refetchQueries(); });
    await act(async () => { view.rerender(tree('b')); });
    expect(visible ?? 0).toBe(0);
    await act(async () => { old.resolve(answer); });
    expect(visible ?? 0).toBe(0);
    await act(async () => { fresh.resolve(answer); });
    expect(visible).toBe(count);
    view.unmount();
    client.clear();
  });
});

it('seat requests returned as a failure value cannot be reopened by a cache write', async () => {
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}}});
  const viewer = {id: 'a', workspaceId: 'ws'};
  const key = hostedSeatRequestsQueryKey('ws', 'a', 'connection');
  const read = jest.mocked(listOwnHostedAgentSeatRequests);
  const ok = {kind: 'ok' as const, requests: []};
  read.mockResolvedValue(ok);
  let visible = false;
  function Screen() {
    visible = useOwnHostedSeatRequests(viewer, 'connection') !== undefined;
    return null;
  }
  const view = render(<QueryClientProvider client={client}><Screen /></QueryClientProvider>);
  await runPermissionLossScenario(403, async status => {
    if (status === 200) {
      await act(async () => {});
    } else {
      read.mockResolvedValueOnce({kind: 'failed', status});
      await act(async () => { await client.refetchQueries(); });
      expect(visible).toBe(false);
      act(() => { client.setQueryData(key, ok); });
    }
    return visible;
  });
  await act(async () => { await client.refetchQueries(); });
  expect(visible).toBe(true);
  view.unmount();
  client.clear();
});

it('pull refresh reports failure without returning the previous hosted list', async () => {
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}}});
  const read = listHostedConnections as jest.Mock;
  read.mockResolvedValue(hosted);
  let refresh!: (options?: {cancelRefetch: boolean}) => Promise<unknown>;
  function Screen() {
    refresh = useHostedConnections('ws').refetch;
    return null;
  }
  const view = render(<QueryClientProvider client={client}><Screen /></QueryClientProvider>);
  await act(async () => {});
  await runPermissionLossScenario(403, async status => {
    if (status !== 200) read.mockRejectedValueOnce(new ApiError(status, 'failed'));
    let result: unknown;
    await act(async () => { result = await refresh(); });
    if (status !== 200) expect(result).not.toHaveProperty('data');
    expect(result).toMatchObject({isError: status !== 200});
    return !(result as {isError: boolean}).isError;
  });
  const pending = createDeferred<typeof hosted>();
  read.mockClear().mockReturnValueOnce(pending.promise);
  await act(async () => {
    const first = refresh();
    const joined = refresh({cancelRefetch: false});
    pending.resolve(hosted);
    await Promise.all([first, joined]);
  });
  expect(read).toHaveBeenCalledTimes(1);
  view.unmount();
  client.clear();
});
