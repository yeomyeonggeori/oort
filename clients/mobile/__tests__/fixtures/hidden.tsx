import type {Channel, Message, RosterMember} from '@momo/core/lib/api';
import {hiddenAuthors} from '@momo/core/features/moderation/blocks';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {QueryClientProvider, type QueryClient} from '@tanstack/react-query';
import {act, screen} from '@testing-library/react-native';
import React from 'react';

import {HiddenContext, NO_HIDING, NOTHING_HIDDEN, type HiddenReports} from '../../src/features/moderation/hiddenContext';
import {SessionProvider} from '../../src/session/useSession';
import {makeQueryClient, member, selfMember, SELF_ID as ME, WS_ID as WS} from '../testkit';

/**
 * 가린 글의 시험 도구 (ADR-0241 D5). 신고한 글에 표식을 심고 화면 나무 전체(낭독 이름과 동작까지)에서 센다. 0을 단정하는 시험은 **같은 재료로
 * 신고하지 않았을 때 표식이 보이는 것**도 함께 단정한다: 그러지 않으면 재료가 틀려도 초록이다.
 */

export {ME, WS};
export const CH = 'cccccccc-1111-4111-8111-cccccccccccc';
export const PEER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
/** 신고된 글을 쓴 사람. */
export const LOUD = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
export const BOT = 'dddddddd-1111-4111-8111-dddddddddddd';
/** 에이전트에게 부탁한 사람. */
export const ASKER = 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee';

/** 신고한 글에 심는 표식. 화면에 저절로 나올 수 없는 낱말이다. */
export const MARK = {
  body: '숨은표식본문',
  name: '숨은표식이름',
  handle: 'hiddenmark',
  file: '숨은표식파일.png',
  link: 'hidden-marker.example/x',
  asker: '숨은표식부탁',
} as const;

/** 목록이 그릴 재료로 쥔 값. 화면에 선 줄은 자식에 있다. */
const MATERIAL = new Set(['data', 'extraData']);

function gather(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(one => gather(one, out));
  else if (value !== null && typeof value === 'object') {
    const node = value as {$$typeof?: symbol; props?: object; children?: unknown};
    if (node.$$typeof === Symbol.for('react.test.json')) {
      for (const [name, prop] of Object.entries(node.props ?? {})) if (!MATERIAL.has(name)) gather(prop, out);
      gather(node.children, out);
    } else if (node.$$typeof === undefined && Object.getPrototypeOf(value) === Object.prototype) {
      Object.values(value).forEach(one => gather(one, out));
    }
  }
}

/** 화면 나무에 있는 글자 모두. 찾은 낱말의 강조가 낱말을 두 조각으로 나눠도 잡히게 이어 붙인 것도 함께 준다. */
export function words(tree: unknown = screen.toJSON()): string {
  const seen: string[] = [];
  gather(tree, seen);
  return seen.join('\n') + seen.join('');
}

/** 화면 나무에 남은 표식. */
export function leaks(tree?: unknown): string[] {
  const all = words(tree);
  return Object.values(MARK).filter(mark => all.includes(mark));
}

const T0 = 1_785_238_380_000;
/** 서버처럼 쓴 때가 앞에 적힌 번호(UUIDv7). */
export function messageId(seq: number): string {
  const hex = (T0 + seq * 60_000).toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${String(seq).padStart(12, '0')}`;
}
export const atMs = (seq: number): number => T0 + seq * 60_000;
export const NOW = atMs(60);

export function say(seq: number, authorMemberId: string, body: string | undefined, over: Partial<Message> = {}): Message {
  return {id: messageId(seq), channelId: CH, seq, hlcTs: atMs(seq), hlcCount: 0, authorMemberId, type: 'text', body, state: 'sent', createdAtMs: atMs(seq), ...over};
}
/** 본문 · 링크 · 첨부에 모두 표식이 든 글. */
export const loud = (seq: number, over: Partial<Message> = {}): Message =>
  say(seq, LOUD, `${MARK.body} ${seq} https://${MARK.link}`, {
    attachments: [{id: messageId(900 + seq), messageId: messageId(seq), name: MARK.file, mime: 'application/pdf', sizeBytes: 1200} as never],
    ...over,
  });

const person = (id: string, displayName: string, handle: string, over: Partial<RosterMember> = {}): RosterMember =>
  member({id, workspaceId: WS, displayName, handle, role: 'member', ...over});
export const roster = [
  person(ME, '서하늘', 'haneul'),
  person(PEER, '도윤재', 'yunjae'),
  person(LOUD, MARK.name, MARK.handle),
  person(BOT, '회의봇', 'meetbot', {kind: 'agent'}),
  person(ASKER, MARK.asker, 'asker'),
];
export const directory = makeDirectory(roster);
export const channels: Channel[] = [{id: CH, workspaceId: WS, kind: 'public', name: '제품', muted: false}];
export const SELF = selfMember({id: ME, workspaceId: WS, displayName: '서하늘', handle: 'haneul'});

/** `ids`를 신고한 사람의 값. */
export function hiding(ids: readonly string[], over: Partial<HiddenReports> = {}): HiddenReports {
  return {...NO_HIDING, book: ids.length === 0 ? NOTHING_HIDDEN : {reported: new Set(ids)}, canReport: true, ...over};
}

/** `people`를 차단한 사람의 값. */
export function blocking(people: readonly string[], over: Partial<HiddenReports> = {}): HiddenReports {
  return {
    ...NO_HIDING,
    book: people.length === 0 ? NOTHING_HIDDEN : {reported: new Set(), blocked: hiddenAuthors(people, roster)},
    canReport: true,
    canBlock: true,
    blocks: people.map(memberId => ({memberId, blockedAtMs: T0})),
    ...over,
  };
}

/** 화면 하나를 제품과 같은 바깥(읽기 · 세션 · 신고 목록)으로 감싼다. */
export function within(node: React.ReactNode, value: HiddenReports, client: QueryClient = makeQueryClient()): React.ReactElement {
  return (
    <QueryClientProvider client={client}>
      <SessionProvider member={SELF}>
        <HiddenContext.Provider value={value}>{node}</HiddenContext.Provider>
      </SessionProvider>
    </QueryClientProvider>
  );
}

/** 걸려 있는 답을 비운다. */
export const rest = (ms = 0) => act(async () => { await new Promise(done => setTimeout(done, ms)); });
