import type {Member} from '@momo/core/lib/api';
import {ApiError} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import React, {useMemo, useState} from 'react';

import {WorkspaceArrivalProvider} from '../src/features/workspace/arrival';
import {INITIAL_NAV, navReducer, type WorkspacePage} from '../src/nav/state';
import {AccountsOverride, type AccountFailure, type AccountsDoor, type PhoneAccount, type Result} from '../src/session/accounts';
import {SessionProvider} from '../src/session/useSession';
import {Shell} from '../src/shell/AppShell';
import {pinServerBase} from './stubServerBase';

// =============================================================================
// 워크스페이스 시트와 「추가」 장의 캡처 하네스 (#4289). 실제 셸 · 실제 시트 · 실제 장이고, 계정의 문(`AccountsOverride`)과 서버만 가짜다. 이름과 메일은 모두 지어냈다.
//
//   `shell-latest-ws-<판>-day`      홈은 `shell-latest-day` 와 같은 씨앗이다
//     one · three · nine            이 폰에 든 워크스페이스의 수. nine 은 가득 찬 폰이다
//     login                         셋 가운데 둘째의 로그인이 끝났다
//     plain                         셋. 소유자도 관리자도 아니다
//     slow                          셋. 바꾸는 일이 끝나지 않는다
//     f<까닭>                       셋. 무엇을 해도 그 까닭으로 안 된다(`funreachable` · `frefused` …)
//     add · join · elsewhere · again  그 장에서 시작한다(추가 · 초대 링크로 온 참여 · 다른 서버의 초대 · 다시 로그인)
// =============================================================================

const NAMES = ['아침상자', '종이배 스튜디오', '주말 합창단', '달빛서점', '겨울 공방', '동네 목공소', '한강 러닝', '바다 건너 사진관', 'Night Garden'];
const MAIL = 'yeoreum@example.com';
const CODE = 'Invite-Code-0123456789abcdef';

const PAGES: Readonly<Record<string, WorkspacePage>> = {
  add: {kind: 'add'},
  join: {kind: 'join', serverUrl: '', inviteCode: CODE},
  elsewhere: {kind: 'join', serverUrl: 'https://other.example.com', inviteCode: CODE},
  again: {kind: 'signIn', workspaceId: 'ws-1', name: NAMES[1] as string, slug: 'paper-boat'},
};

const kindOf = (surface: string): string => /^shell-latest-ws-(.+)-day$/.exec(surface)?.[1] ?? 'three';
export function isWorkspacesSurface(surface: string): boolean {
  return surface.startsWith('shell-latest-ws-');
}

/** 서버의 답: 운영자가 맞고, 만들기는 된다. 나머지는 홈의 씨앗이 답한다. */
export function seedWorkspaces(client: QueryClient, surface: string, ws: string, self: string): void {
  const kind = kindOf(surface);
  pinServerBase('https://team.example.com');
  client.setQueryData(['roster', ws], (roster: {id: string}[] | undefined) =>
    roster?.map(one => (one.id === self ? {...one, email: MAIL, role: kind === 'plain' ? 'member' : 'owner'} : one)));
  client.setQueryDefaults(['settings', 'provider-link'], {gcTime: Infinity});
  client.setQueryData(['settings', 'provider-link'], {schema: 'momo.provider_link.v0', configured: false, source: 'none'});
  const rest = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: {method?: string; body?: unknown}) => {
    if (init?.method === 'POST' && String(input).endsWith('/v1/workspaces')) {
      const {slug, name} = JSON.parse(String(init.body)) as {slug: string; name: string};
      await wait(700);
      const taken = slug === 'taken';
      const body = JSON.stringify(taken ? {error: {code: 'conflict', message: 'slug taken'}} : {workspaceId: 'ws-made', slug, name});
      return {status: taken ? 409 : 201, ok: !taken, headers: {get: () => null}, text: async () => body, json: async () => JSON.parse(body) as unknown} as unknown as Response;
    }
    return rest(input as string, init as RequestInit);
  }) as unknown as typeof fetch;
}

const placeOf = (index: number, member: Member): string => (index === 0 ? member.workspaceId : `ws-${index}`);
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function WorkspacesSurface({surface, client, member}: {surface: string; client: QueryClient; member: Member}): React.JSX.Element {
  const kind = kindOf(surface);
  const reason = kind.startsWith('f') ? (kind.slice(1) as AccountFailure | 'needslogin' | 'otherserver' | 'sameplace') : null;
  const [at, setAt] = useState(0);
  const [turn, setTurn] = useState(0);
  const [cache, setCache] = useState(client);
  const [switching, setSwitching] = useState<string | null>(null);
  const [gone, setGone] = useState<readonly string[]>([]);
  const [names, setNames] = useState<readonly string[]>(() => NAMES.slice(0, kind === 'one' ? 1 : kind === 'nine' ? 9 : 3));
  const door = useMemo<AccountsDoor>(() => {
    const accounts = names.flatMap<PhoneAccount>((workspaceName, index) => gone.includes(`a${index}`) ? [] : [{
      key: `a${index}`, workspaceId: placeOf(index, member), workspaceName, slug: null, iconUrl: null,
      memberId: member.id, displayName: member.displayName, active: index === at, needsLogin: kind === 'login' && index === 1, receivesPush: index === 0,
    }]);
    const go = (index: number, name: string) => {
      const [here, place] = [placeOf(at, member), placeOf(index, member)];
      // 앱처럼 계정마다 캐시가 따로다. 앞 워크스페이스의 씨앗을 새 열쇠로 옮겨 담아, 새 홈이 같은 하루를 그린다.
      const next = new QueryClient({defaultOptions: {queries: {staleTime: Infinity, gcTime: Infinity, retry: false}}});
      for (const query of cache.getQueryCache().getAll()) {
        if (query.state.data !== undefined) next.setQueryData(query.queryKey.map(part => (part === here ? place : part)), query.state.data);
      }
      next.setQueryData(['settings', 'workspace', place], {id: place, slug: 'place', name, updatedAtMs: 0});
      setCache(next);
      setAt(index);
      setTurn(now => now + 1);
    };
    const fail = (): Result<never> => {
      const known = {needslogin: 'needsLogin', otherserver: 'otherServer', sameplace: 'samePlace'} as Record<string, AccountFailure>;
      return {ok: false, reason: known[reason as string] ?? (reason as AccountFailure), cause: new ApiError(401, 'invalid credentials')};
    };
    const add = async (name: string, password: string): Promise<Result<{key: string; existing: boolean}>> => {
      await wait(900);
      if (reason !== null) return fail();
      if (password.startsWith('wrong')) return {ok: false, reason: 'refused', cause: new ApiError(401, 'invalid credentials')};
      setNames(now => [...now, name]);
      go(names.length, name);
      return {ok: true, value: {key: `a${names.length}`, existing: false}};
    };
    return {
      accounts,
      switching,
      canAdd: accounts.length < 9,
      switchTo: async key => {
        setSwitching(key);
        await wait(kind === 'slow' ? 600_000 : 900);
        setSwitching(null);
        if (reason !== null) return fail();
        const index = Number(key.slice(1));
        go(index, names[index] ?? '');
        return {ok: true, value: undefined};
      },
      addByLogin: ({password}) => add('겨울 공방', password),
      addByInvite: ({password}) => add('달빛서점', password),
      signOut: async key => {
        setGone(now => [...now, key]);
        if (key === `a${at}`) {
          const next = names.findIndex((_, index) => index !== at && !gone.includes(`a${index}`));
          if (next >= 0) go(next, names[next] ?? '');
        }
        return {ok: true, value: {server: Promise.resolve(reason === null ? 'revoked' : 'unconfirmed')}};
      },
    };
  }, [names, gone, at, switching, kind, reason, cache, member]);
  const page = turn === 0 ? PAGES[kind] : undefined;
  const me = useMemo(() => ({...member, workspaceId: placeOf(at, member)}), [member, at]);
  return (
    <AccountsOverride.Provider value={door}>
      <WorkspaceArrivalProvider>
        <QueryClientProvider key={turn} client={cache}>
          <SessionProvider member={me}>
            <Shell initialNav={page === undefined ? INITIAL_NAV : navReducer(INITIAL_NAV, {type: 'openWorkspacePage', page})} />
          </SessionProvider>
        </QueryClientProvider>
      </WorkspaceArrivalProvider>
    </AccountsOverride.Provider>
  );
}
