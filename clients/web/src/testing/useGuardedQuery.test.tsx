// @vitest-environment jsdom
import {useState, type ReactNode} from 'react';
import {act, cleanup, render, renderHook} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {ApiError} from '@momo/core/lib/api';
import {createDeferred} from '@momo/core/testkit';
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

afterEach(cleanup);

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
