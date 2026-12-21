import type { MessageAttachment } from '@momo/core/lib/api';
import { cleanup, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';

import { installCoreHost, resetCoreHost, type SessionPort } from '@momo/core/runtime/host';
import { act } from '@testing-library/react-native';

import { AttachmentList } from '../src/features/attachments/AttachmentList';
import { forgetAttachmentContent } from '../src/features/attachments/content';
import { resetThemeFileCardsForTest } from '../src/features/attachments/ThemeFileCard';

// 폰 대화의 세팅 카드(#6244, ADR-0186 C10-22 2 · C10-26 「공유 창 · 세팅 카드」 칸 폰 줄): 웹과 같은 조건 · 같은 판정. 사람이 올린 세팅 파일만
// 카드(머리 · 이름 · 견본)이고, 에이전트 · 쓴 이 모름 · 판정에 진 파일 · 실제 크기 초과는 지금의 파일 카드다. 폰 카드는 보기만이라 단추가
// 없고, 고친 색이 든 세팅은 문서의 한 줄을 보인다.

jest.mock('../src/session/useSession', () => ({
  useSession: () => ({ workspaceId: 'ws', member: { id: 'self' }, signOut: jest.fn() }),
}));

const mockBodies = new Map<string, string>();
const mockDownloads: string[] = [];
const mockDecoded: string[] = [];
/** 있으면 내려받기가 이 약속이 풀릴 때까지 기다린다(늦게 오는 답). */
let mockGate: Promise<void> | null = null;
jest.mock('../src/features/attachments/content', () => ({
  ...jest.requireActual('../src/features/attachments/content'),
  downloadAttachmentFile: jest.fn(async (_ws: string, _ch: string, attachment: { id: string }) => {
    mockDownloads.push(attachment.id);
    if (mockGate) await mockGate;
    const text = mockBodies.get(attachment.id) ?? '';
    return {
      uri: 'file:///cache/' + attachment.id,
      exists: true,
      size: new TextEncoder().encode(text).length,
      text: async () => {
        mockDecoded.push(attachment.id);
        return text;
      },
    };
  }),
}));

const hex = (r: number, g: number, b: number) => '#' + [r, g, b].map(c => c.toString(16).padStart(2, '0')).join('').toUpperCase();
const sea = { format: 'oort-theme', version: 1, id: 'look', name: '노을 산책', extends: 'oort:noeul', text: { density: 'spacious' } };
const edited = { ...sea, name: '바다 안개', extends: 'oort:dawnsky', overrides: { dark: { band: hex(0x14, 0x1b, 0x2b) } } };
let serial = 0;
function att(text: string, extra: { sizeBytes?: number } = {}): MessageAttachment {
  serial += 1;
  const id = 'theme-' + serial;
  mockBodies.set(id, text);
  return { id, name: '세팅.oort-theme.json', mime: 'application/json', sizeBytes: extra.sizeBytes ?? new TextEncoder().encode(text).length };
}

beforeEach(() => {
  mockBodies.clear();
  mockDownloads.length = 0;
  mockDecoded.length = 0;
  resetThemeFileCardsForTest();
});
afterEach(() => {
  cleanup();
  resetCoreHost();
});

let mockMember: { id: string; workspaceId: string } | null = null;
function signInAs(id: string | null) {
  mockMember = id === null ? null : { id, workspaceId: 'ws' };
  const port: SessionPort = {
    getAccessToken: () => (mockMember ? 'at' : null),
    getRefreshToken: () => (mockMember ? 'rt' : null),
    getPersistedSession: () => (mockMember ? ({ refreshToken: 'rt', realtimeWebSocketUrl: '', member: mockMember } as never) : null),
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({ apiBase: () => 'http://oort.test', absoluteApiBase: () => 'http://oort.test', buildMode: () => 'test', session: port });
}

describe('폰 세팅 카드', () => {
  it('판정 · 받은 파일의 기억은 계정마다이고, 세션 경계 뒤 늦게 온 답은 그리지도 기억하지도 않는다', async () => {
    signInAs('doyun');
    const shared = att(JSON.stringify(sea));
    const first = render(<AttachmentList channelId="ch" attachments={[shared]} themeCard={{ authorKind: 'human', messageType: 'text', authorName: '한서연', mine: false }} />);
    await waitFor(() => expect(screen.getByTestId('theme-file-card-name').props.children).toBe('노을 산책'));
    first.unmount();
    // 같은 폰 · 같은 첨부를 다른 계정이 열면 그 계정으로 다시 받아 판정한다.
    forgetAttachmentContent();
    signInAs('seoyeon');
    mockBodies.set(shared.id, JSON.stringify({ ...sea, name: '바다 안개' }));
    const second = render(<AttachmentList channelId="ch" attachments={[shared]} themeCard={{ authorKind: 'human', messageType: 'text', authorName: '한서연', mine: false }} />);
    await waitFor(() => expect(screen.getByTestId('theme-file-card-name').props.children).toBe('바다 안개'));
    expect(mockDownloads).toEqual([shared.id, shared.id]);
    second.unmount();

    // 앞 세션에서 떠난 읽기가 경계 뒤에 돌아오면 버린다: 같은 사람이 다시 들어와도(새 로그인 세대) 다시 받는다.
    const late = att(JSON.stringify(sea));
    let release!: () => void;
    mockGate = new Promise<void>(resolve => {
      release = resolve;
    });
    const third = render(<AttachmentList channelId="ch" attachments={[late]} themeCard={{ authorKind: 'human', messageType: 'text', authorName: '한서연', mine: false }} />);
    await waitFor(() => expect(mockDownloads).toContain(late.id));
    forgetAttachmentContent();
    signInAs('seoyeon');
    mockGate = null;
    await act(async () => release());
    third.unmount();
    render(<AttachmentList channelId="ch" attachments={[late]} themeCard={{ authorKind: 'human', messageType: 'text', authorName: '한서연', mine: false }} />);
    await waitFor(() => expect(screen.getByTestId('theme-file-card')).toBeTruthy());
    expect(mockDownloads.filter(id => id === late.id)).toHaveLength(2);
  });

  it('사람이 올린 세팅 파일은 카드(머리 · 이름 · 견본)이고 단추가 없다', async () => {
    render(<AttachmentList channelId="ch" attachments={[att(JSON.stringify(sea))]} themeCard={{ authorKind: 'human', messageType: 'text', authorName: '한서연', mine: false }} />);
    await waitFor(() => expect(screen.getByTestId('theme-file-card')).toBeTruthy());
    expect(screen.getByTestId('theme-file-card-heading').props.children).toBe('한서연 님의 세팅');
    expect(screen.getByTestId('theme-file-card-name').props.children).toBe('노을 산책');
    // 견본은 꾸밈이라 보조기술에서 숨는다(카드 이름표가 말한다).
    expect(screen.getByTestId('theme-file-card-swatch', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.queryByTestId('attachment-item')).toBeNull();
    expect(screen.queryByTestId('theme-file-card-view-only')).toBeNull();
    expect(screen.UNSAFE_queryAllByProps({ accessibilityRole: 'button' })).toHaveLength(0);
  });

  it('고친 색이 든 세팅은 보기만 한 줄을 보인다', async () => {
    render(<AttachmentList channelId="ch" attachments={[att(JSON.stringify(edited))]} themeCard={{ authorKind: 'human', messageType: 'text', authorName: '박도윤', mine: false }} />);
    await waitFor(() => expect(screen.getByTestId('theme-file-card-view-only')).toBeTruthy());
    expect(screen.getByTestId('theme-file-card-view-only').props.children).toBe('색을 고친 테마는 맥·웹에서 적용할 수 있어요.');
  });

  it.each([
    ['에이전트가 올린 파일', () => att(JSON.stringify(sea)), 'agent', 0, 0],
    ['쓴 이를 모르는 글의 파일', () => att(JSON.stringify(sea)), null, 0, 0],
    ['메타데이터가 8,192바이트를 넘는 파일', () => att(JSON.stringify(sea), { sizeBytes: 8193 }), 'human', 0, 0],
    ['실제 크기가 상한을 넘는 파일(글로 읽지 않음)', () => att(JSON.stringify({ ...sea, pad: 'x'.repeat(8300) }), { sizeBytes: 600 }), 'human', 1, 0],
    ['깨진 파일', () => att('{'), 'human', 1, 1],
  ] as const)('%s는 지금의 파일 카드다', async (_label, make, kind, fetches, reads) => {
    render(<AttachmentList channelId="ch" attachments={[make()]} themeCard={{ authorKind: kind, messageType: 'text', authorName: '한서연', mine: false }} />);
    await waitFor(() => expect(screen.getByTestId('attachment-item')).toBeTruthy());
    expect(screen.queryByTestId('theme-file-card')).toBeNull();
    expect(mockDownloads).toHaveLength(fetches);
    expect(mockDecoded).toHaveLength(reads);
  });
});
