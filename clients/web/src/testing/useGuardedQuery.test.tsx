// @vitest-environment jsdom
import {useEffect, useState, type ReactNode} from 'react';
import {act, cleanup, render, renderHook} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {ApiError} from '@momo/core/lib/api';
import {createDeferred} from '@momo/core/testkit';
import {queryClientFor} from '@/app/queryClient';
import {AccountQueryProvider} from '@/app/AccountQueryProvider';
import {useGuardedQuery} from '@/lib/useGuardedQuery';

const account = vi.hoisted(() => ({key: '1:A'}));
vi.mock('@/app/accountData', () => ({}));
vi.mock('@/lib/session', () => ({
  subscribeSession: () => () => {},
  subscribeAccountErased: () => () => {},
}));
vi.mock('@/app/queryClient', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/queryClient')>(),
  currentAccountKey: () => account.key,
}));

const makeClient = () => new QueryClient();
function wrapperFor(client: QueryClient) {
  return function Wrapper({children}: {children: ReactNode}) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

afterEach(() => {
  cleanup();
  account.key = '1:A';
});

it('shares denial but not answers, rejects a pre-denial 200 and stays locked on 500', async () => {
  const client = makeClient();
  const slow = createDeferred<string>();
  const denied = vi.fn();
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

it('remounts local state on slot 1 generation A → B → A', async () => {
  const old = createDeferred<string>();
  const fresh = createDeferred<string>();
  let request = () => old.promise;
  let local = '';
  let data: string | undefined;
  let status = '';
  let failure = 403;
  function Screen() {
    status = useGuardedQuery({
      scopeKey: 'permission', queryKey: ['permission'],
      queryFn: async () => { throw new ApiError(failure, 'failed'); },
    }).state;
    [local] = useState(account.key);
    data = useGuardedQuery({scopeKey: 'x', queryKey: ['x'], queryFn: () => request()}).data;
    return null;
  }
  const tree = () => <AccountQueryProvider><Screen /></AccountQueryProvider>;
  const view = render(tree());
  await act(async () => {});
  expect(status).toBe('denied');
  account.key = '1:B';
  failure = 500;
  request = async () => 'B';
  await act(async () => { view.rerender(tree()); });
  expect(local).toBe('1:B');
  expect(data).toBe('B');
  expect(status).toBe('error');
  account.key = '1:A';
  request = () => fresh.promise;
  view.rerender(tree());
  expect(local).toBe('1:A');
  await act(async () => { old.resolve('old A'); });
  expect(data).toBeUndefined();
  await act(async () => { fresh.resolve('fresh A'); });
  expect(data).toBe('fresh A');
});

it.each([
  {start: '1:-', next: '1:A', end: '1:-', drafts: ['1:-', '1:-'], unmounts: [0, 1]},
  {start: '1:A', next: '1:-', end: '1:B', drafts: ['1:-', '1:-'], unmounts: [1, 1]},
  {start: '1:A', next: '1:B', end: '1:A', drafts: ['1:B', '1:A'], unmounts: [1, 2]},
  {start: '1:-', next: '2:A', end: '1:A', drafts: ['2:A', '1:A'], unmounts: [1, 2]},
])('tracks mounts across $start → $next → $end', ({start, next, end, drafts, unmounts}) => {
  const unmount = vi.fn();
  function Form() {
    const [draft] = useState(account.key);
    useEffect(() => () => { unmount(); }, []);
    return <span>{draft}</span>;
  }
  const tree = () => <AccountQueryProvider><Form /></AccountQueryProvider>;
  account.key = start;
  const view = render(tree());
  account.key = next;
  view.rerender(tree());
  expect(view.container.textContent).toBe(drafts[0]);
  expect(unmount).toHaveBeenCalledTimes(unmounts[0]!);
  account.key = end;
  view.rerender(tree());
  expect(view.container.textContent).toBe(drafts[1]);
  expect(unmount).toHaveBeenCalledTimes(unmounts[1]!);
});

it('drops the denial on logout before the next account fills the slot', async () => {
  let failure = 403;
  function Screen() {
    const query = useGuardedQuery({
      scopeKey: 'logout', queryKey: ['item'],
      queryFn: async () => { throw new ApiError(failure, 'failed'); },
    });
    return <span>{query.state}</span>;
  }
  const tree = () => <AccountQueryProvider><Screen /></AccountQueryProvider>;
  const view = render(tree());
  await act(async () => {});
  expect(view.container.textContent).toBe('denied');
  failure = 500;
  account.key = '1:-';
  await act(async () => { view.rerender(tree()); });
  expect(view.container.textContent).toBe('error');
});

it.each([1, 2])('clear resets active readers and denial locks only for slot %i', async slot => {
  const client = queryClientFor(slot, 'A');
  const other = queryClientFor(3 - slot, 'A');
  const useItem = () => useGuardedQuery({
    scopeKey: 'visible', queryKey: ['item'], queryFn: async () => 'private',
  });
  const active = renderHook(useItem, {wrapper: wrapperFor(client)});
  const peer = renderHook(useItem, {wrapper: wrapperFor(other)});
  const blocked = renderHook((code: number) => useGuardedQuery({
    scopeKey: 'blocked', queryKey: [code], queryFn: async () => { throw new ApiError(code, 'failed'); },
  }), {wrapper: wrapperFor(client), initialProps: 403});
  await act(async () => {});
  expect(active.result.current.data).toBe('private');
  expect(blocked.result.current.state).toBe('denied');
  client.setQueryData(['cached'], 'private');
  act(() => client.clear());
  expect(client.getQueryData(['cached'])).toBeUndefined();
  expect(active.result.current).toMatchObject({state: 'checking', data: undefined});
  expect(blocked.result.current.state).toBe('checking');
  expect(peer.result.current.data).toBe('private');
  await act(async () => { blocked.rerender(500); });
  expect(blocked.result.current.state).toBe('error');
});
