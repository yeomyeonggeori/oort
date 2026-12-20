import fs from 'node:fs';
import path from 'node:path';
import {contrast} from '@momo/core/design/color';
import type {MessageRefStub, ResolvedMessageRef} from '@momo/core/features/timeline/originRef';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import * as api from '@momo/core/lib/api';
import {act, cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';
import '../src/boot/polyfills';
import {HEAD_MAX_SCALE} from '../src/design/atoms';
import {FixedScheme} from '../src/design/theme';
import {darkPalette, font, lightPalette, line, type Palette} from '../src/design/tokens';
import {MessageRow, sameMessageRowProps, type MessageRowProps} from '../src/features/conversation/MessageRow';
import {OriginLine, originLineCopy, useOriginRefs} from '../src/features/conversation/OriginLine';
import {formatIsolatedKoreanMessage} from '../src/i18n/useFormatMessage';
import {flat, member, message, OTHER_ID, SELF_ID} from './testkit';

const AGENT = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', GONE = 'dddddddd-1111-4111-8111-dddddddddddd';
const CH_PUB = 'cccccccc-1111-4111-8111-000000000001', CH_PRIV = 'cccccccc-1111-4111-8111-000000000002', CH_DM = 'cccccccc-1111-4111-8111-000000000003', CH_ARCH = 'cccccccc-1111-4111-8111-000000000004';
const STUB: MessageRefStub = {id: 'ref-origin-1', role: 'origin', kind: 'message', ordinal: 0}, MENTION: MessageRefStub = {id: 'ref-mention-1', role: 'mention', kind: 'message', ordinal: 1};
const DIR = makeDirectory([member({id: SELF_ID, displayName: '이서준', handle: 'seojun'}), member({id: OTHER_ID, displayName: '김인턴', handle: 'intern-kim'}), member({id: AGENT, displayName: '코메토', handle: 'cometo', kind: 'agent'})]);
const CHS: api.Channel[] = [{id: CH_PUB, workspaceId: 'ws', kind: 'public', name: '배포', muted: false}, {id: CH_PRIV, workspaceId: 'ws', kind: 'private', name: '비밀방', muted: false}, {id: CH_DM, workspaceId: 'ws', kind: 'dm', name: '', memberIds: [SELF_ID, OTHER_ID], muted: false}, {id: CH_ARCH, workspaceId: 'ws', kind: 'public', name: '보관방', archivedAtMs: 1_700_000_000_000, muted: false}];
const READY: ResolvedMessageRef = {id: STUB.id, role: 'origin', kind: 'message', state: 'ready', onBehalfOfMemberId: OTHER_ID, channelId: CH_PUB, messageId: 'orig-1', seq: 3};
const ROW = (over: Partial<MessageRowProps> = {}): MessageRowProps => ({message: message(1, {authorMemberId: AGENT, body: '보고합니다', refs: [STUB], resolvedRefs: [READY]}), startsGroup: true, directory: DIR, chips: [], nowMs: 1_700_000_010_000, channels: CHS, actions: {myMemberId: SELF_ID, onToggleReaction: async () => {}, onEdit: async () => {}, onDelete: async () => {}}, ...over});
afterEach(() => { cleanup(); jest.restoreAllMocks(); });

describe('OriginLine · MessageRow 출처 한 줄 (#7842)', () => {
  it('묶음 첫 글에만 답글 줄 크기로 한 줄, origin 없음·모방·mention·이어지는 줄 0건, VoiceOver 순서', () => {
    const {rerender} = render(<MessageRow {...ROW()} />);
    const node = screen.getByTestId('origin-line-text');
    expect(node.props).toMatchObject({children: '김인턴 님 요청 · ↗ #배포', numberOfLines: 1, maxFontSizeMultiplier: HEAD_MAX_SCALE});
    expect(flat(node.props.style)).toMatchObject({fontSize: font.meta, lineHeight: line.meta});
    expect(screen.queryByRole('button', {name: /배포/})).toBeNull();
    const label = String(screen.getByTestId('message-row').props.accessibilityLabel);
    expect(label.indexOf('김인턴 님 요청, #배포')).toBeGreaterThan(-1);
    expect(label.indexOf('김인턴 님 요청, #배포')).toBeLessThan(label.indexOf('보고합니다'));
    expect(label).not.toContain('↗');
    for (const next of [ROW({startsGroup: false}), ROW({message: message(2, {authorMemberId: AGENT, body: '김인턴 님 요청 · ↗ #배포'})}), ROW({message: message(3, {authorMemberId: AGENT, body: '멘션만', refs: [MENTION]})})]) { rerender(<MessageRow {...next} />); expect(screen.queryByTestId('origin-line')).toBeNull(); }
  });
  it('D7 여섯 경우 · hidden 비공개 경계 · 보관 채널 서버 범위 · sameMessageRowProps 교체', () => {
    const ctx = {directory: DIR, channels: CHS, myMemberId: SELF_ID, formatMessage: formatIsolatedKoreanMessage};
    expect([originLineCopy(READY, ctx).visual, originLineCopy({...READY, rootId: 'r-1'}, ctx).visual, originLineCopy({...READY, channelId: CH_DM}, ctx).visual, originLineCopy({...READY, onBehalfOfMemberId: SELF_ID}, ctx).visual]).toEqual(['김인턴 님 요청 · ↗ #배포', '김인턴 님 요청 · ↗ #배포 › 스레드', '김인턴 님 요청 · ↗ 김인턴 님과의 대화', '내 요청 · ↗ #배포']);
    const hid = originLineCopy({id: STUB.id, role: 'origin', kind: 'message', state: 'hidden', onBehalfOfMemberId: OTHER_ID, channelId: CH_PRIV, excerpt: '비밀발췌'}, ctx);
    expect(hid).toMatchObject({visual: '김인턴 님 요청 · 볼 수 없는 대화', spoken: '김인턴 님 요청, 볼 수 없는 대화', muted: true});
    for (const leak of ['↗', '비밀방', '비밀발췌']) { expect(hid.visual).not.toContain(leak); expect(hid.spoken).not.toContain(leak); }
    expect([originLineCopy({...READY, state: 'deleted'}, ctx).visual, originLineCopy({...READY, onBehalfOfMemberId: GONE}, ctx).visual, originLineCopy({...READY, onBehalfOfMemberId: undefined}, ctx).visual, originLineCopy({...READY, channelId: CH_ARCH}, ctx).visual, originLineCopy({...READY, channelId: CH_ARCH}, {...ctx, channels: CHS.filter(c => !c.archivedAtMs)}).visual]).toEqual(['김인턴 님 요청 · 지워진 글', '나간 멤버 요청 · ↗ #배포', '요청으로 보낸 글 · ↗ #배포', '김인턴 님 요청 · ↗ #보관방', '김인턴 님 요청 · 볼 수 없는 대화']);
    const a = ROW({message: message(9, {authorMemberId: AGENT, refs: [STUB]})});
    expect(sameMessageRowProps(a, {...a, resolvedOriginRefs: new Map([['msg-9', [READY]]])})).toBe(false);
  });
  it('읽을 때 풀린 글 0회 · 중복 1회 · 지연/실패 0이동 · 계정 전환/403 옛 응답 폐기 · 영속 저장 0건', async () => {
    let settle!: (v: {refs: Record<string, ResolvedMessageRef[]>}) => void;
    const spy = jest.spyOn(api, 'resolveVisibleOriginRefs').mockImplementation(() => new Promise(r => { settle = r; }));
    let hook!: ReturnType<typeof useOriginRefs>;
    function Harness({viewer}: {viewer: string}) { hook = useOriginRefs('ws', 'ch', viewer); return null; }
    const {rerender} = render(<Harness viewer={SELF_ID} />);
    const pre = message(10, {authorMemberId: AGENT, refs: [STUB], resolvedRefs: [READY]}), live = message(11, {authorMemberId: AGENT, refs: [STUB]});
    act(() => { hook.resolveVisible([pre]); }); expect(spy).toHaveBeenCalledTimes(0);
    act(() => { hook.resolveVisible([live, live]); hook.resolveVisible([live]); });
    expect(spy).toHaveBeenCalledTimes(1); expect(spy.mock.calls[0][1].map(m => m.id)).toEqual([live.id]);
    rerender(<Harness viewer={OTHER_ID} />); await act(async () => { settle({refs: {[live.id]: [READY]}}); }); expect(hook.originRefs.size).toBe(0);
    spy.mockRejectedValueOnce(new api.ApiError(403, 'forbidden', 'forbidden'));
    await act(async () => { hook.resolveVisible([message(12, {authorMemberId: AGENT, refs: [STUB]})]); }); expect(hook.originRefs.size).toBe(0);
    render(<OriginLine originRef={undefined} directory={DIR} channels={CHS} myMemberId={SELF_ID} />);
    expect(flat(screen.getByTestId('origin-line-hold', {includeHiddenElements: true}).props.style)).toMatchObject({fontSize: font.meta, lineHeight: line.meta, opacity: 0});
    expect(fs.readFileSync(path.resolve(__dirname, '../src/features/conversation/OriginLine.tsx'), 'utf8')).not.toMatch(/mmkv|storage\/kv|searchIndex/i);
  });
  it.each([['light', lightPalette], ['dark', darkPalette]] as ReadonlyArray<readonly ['light' | 'dark', Palette]>)('밝고 어두운 화면(%s) AA 대비와 일곱 언어 사전 누락 0건', (scheme, palette) => {
    render(<FixedScheme scheme={scheme}><OriginLine originRef={READY} directory={DIR} channels={CHS} myMemberId={SELF_ID} /></FixedScheme>);
    const color = String(flat(screen.getByTestId('origin-line-text').props.style).color);
    for (const bg of [palette.bg, palette.surface]) expect(contrast(color, bg)).toBeGreaterThanOrEqual(4.5);
    const keys = ['timeline.origin.requester', 'timeline.origin.requesterSelf', 'timeline.origin.requesterGone', 'timeline.origin.requesterAnonymous', 'timeline.origin.channelThread', 'timeline.origin.dm', 'timeline.origin.deleted', 'timeline.origin.lineReady', 'timeline.origin.linePlain', 'timeline.sentPlaces.hidden'];
    for (const loc of ['en-US', 'es-419', 'fr-FR', 'ja-JP', 'ko-KR', 'zh-Hans', 'zh-Hant']) {
      const cat = JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../../packages/momo-core/src/i18n/catalogs/${loc}/timeline.json`), 'utf8')) as Record<string, string>;
      for (const k of keys) expect((cat[k] ?? '').trim().length).toBeGreaterThan(0);
    }
  });
});
