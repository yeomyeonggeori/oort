import React from 'react';
import {act, cleanup, render, renderHook} from '@testing-library/react-native';
import {QueryClientProvider, type QueryClient} from '@tanstack/react-query';
import {ApiError} from '@momo/core/lib/api';
import {createDeferred, selfMember} from '@momo/core/testkit';
import {SessionProvider} from '../src/session/useSession';
import {createQueryClient as makeClient} from '../src/query/queryClient';
import {useGuardedQuery} from '../src/query/useGuardedQuery';

function wrapperFor(client: QueryClient) {
  return function Wrapper({children}: {children: React.ReactNode}) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

afterEach(cleanup);

it('shares denial but not answers, rejects a pre-denial 200 and stays locked on 500', async () => {
  const client = makeClient();
  const slow = createDeferred<string>();
  const denied = jest.fn();
  let fetchTab = async () => 'owned';
  const {result} = renderHook(() => {
    const tab = useGuardedQuery({
      scopeKey: 'team', queryKey: ['tab'], queryFn: () => fetchTab(), onDenied: denied,
    });
    const filter = useGuardedQuery({
      scopeKey: 'team', queryKey: ['filter'], queryFn: () => slow.promise,
    });
    const other = useGuardedQuery({
      scopeKey: 'other', queryKey: ['tab'], queryFn: async () => 'other',
    });
    if (tab.state !== 'granted') {
      const hidden: undefined = tab.data;
      expect(hidden).toBeUndefined();
    }
    return {tab, filter, other};
  }, {wrapper: wrapperFor(client)});
  await act(async () => {});
  expect(result.current.tab.data).toBe('owned');
  expect(result.current.filter.data).toBeUndefined();
  const forbidden = new ApiError(403, 'blocked');
  fetchTab = async () => { throw forbidden; };
  await act(async () => { await result.current.tab.refetch(); });
  expect(denied).toHaveBeenCalledWith(forbidden);
  expect(result.current.tab).toMatchObject({state: 'denied', data: undefined});
  expect(result.current.filter).toMatchObject({state: 'denied', data: undefined});
  await act(async () => { slow.resolve('late'); });
  expect(result.current.filter).toMatchObject({state: 'denied', data: undefined});
  fetchTab = async () => { throw new ApiError(500, 'offline'); };
  await act(async () => { await result.current.tab.refetch(); });
  expect(result.current.tab).toMatchObject({state: 'denied', data: undefined, fetching: false});
  expect(denied).toHaveBeenCalledTimes(1);
  expect(result.current.other.data).toBe('other');
  fetchTab = async () => 'fresh';
  await act(async () => { await result.current.tab.refetch(); });
  expect(result.current.tab).toMatchObject({state: 'granted', data: 'fresh'});
});

it('keeps the lock across filter remounts and discards a superseded response', async () => {
  const client = makeClient();
  const old = createDeferred<string>();
  let request = () => old.promise;
  const {result, rerender} = renderHook((filter: string) => useGuardedQuery({
    scopeKey: 'records', queryKey: [filter], queryFn: () => request(),
  }), {initialProps: 'first', wrapper: wrapperFor(client)});
  request = async () => 'current';
  await act(async () => { await result.current.refetch(); });
  await act(async () => { old.resolve('stale'); });
  expect(result.current.data).toBe('current');
  request = async () => { throw new ApiError(403, 'blocked'); };
  await act(async () => { await result.current.refetch(); });
  request = async () => { throw new ApiError(500, 'offline'); };
  await act(async () => { rerender('second'); });
  expect(result.current).toMatchObject({state: 'denied', data: undefined, fetching: false});
});

it.each(['id', 'workspaceId'])('purges all readers on %s A → B → A and clear', async field => {
  const client = makeClient();
  const old = createDeferred<string>();
  const fresh = createDeferred<string>();
  let request = () => old.promise;
  let data: string | undefined;
  let second: string | undefined;
  let status = '';
  let failure = 403;
  function Screen() {
    status = useGuardedQuery({
      scopeKey: 'permission', queryKey: ['permission'],
      queryFn: async () => { throw new ApiError(failure, 'failed'); },
    }).state;
    data = useGuardedQuery({scopeKey: 'x', queryKey: ['x'], queryFn: () => request()}).data;
    second = useGuardedQuery({scopeKey: 'y', queryKey: ['y'], queryFn: async () => 'peer'}).data;
    return null;
  }
  const tree = (value: string) => (
    <QueryClientProvider client={client}>
      <SessionProvider member={selfMember({[field]: value})}><Screen /></SessionProvider>
    </QueryClientProvider>
  );
  const view = render(tree('A'));
  await act(async () => {});
  expect(status).toBe('denied');
  failure = 500;
  request = async () => 'B';
  await act(async () => { view.rerender(tree('B')); });
  expect(data).toBe('B');
  expect(status).toBe('error');
  request = () => fresh.promise;
  await act(async () => { view.rerender(tree('A')); });
  await act(async () => { old.resolve('old A'); });
  expect(data).toBeUndefined();
  await act(async () => { fresh.resolve('fresh A'); });
  expect(data).toBe('fresh A');
  expect(second).toBe('peer');
  act(() => client.clear());
  expect(data).toBeUndefined();
  expect(second).toBeUndefined();
});
