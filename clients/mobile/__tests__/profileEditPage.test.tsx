import {makeDirectory} from '@momo/core/features/workspace/directory';
import {ApiError, type RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Linking, Modal, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {ThemeProvider} from '../src/design/theme';
import {lightPalette} from '../src/design/tokens';
import type {AvatarPhotoPorts, AvatarPickOutcome} from '../src/features/profile/avatarPhoto';
import {ProfileEditPage} from '../src/features/profile/ProfileEditPage';
import {workspaceKeys} from '../src/features/workspace/queries';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {pinReduceMotion} from './fixtures/reduceMotion';

// =============================================================================
// 프로필 한 장 (확정 시안 3 A, #4489 · #4279): 사진 · 이름을 고치고 「저장」 한 번
//
// 서버 호출과 세션 쓰기만 가짜다. 포트는 호출을 기록한다.
// =============================================================================

const mockRename = jest.fn();
const mockRenameAgent = jest.fn();
const mockCreate = jest.fn();
const mockComplete = jest.fn();
const mockRemove = jest.fn();
jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  changeMyDisplayName: (...a: unknown[]) => mockRename(...a),
  renameAgent: (...a: unknown[]) => mockRenameAgent(...a),
  createMyAvatarUpload: (...a: unknown[]) => mockCreate(...a),
  completeMyAvatarUpload: (...a: unknown[]) => mockComplete(...a),
  removeMyAvatar: (...a: unknown[]) => mockRemove(...a),
}));

const mockReplaceMember = jest.fn();
let mockSameAccount = true;
jest.mock('../src/storage/secureSession', () => ({
  ...jest.requireActual('../src/storage/secureSession'),
  captureSlotGeneration: () => () => mockSameAccount,
  replacePersistedMember: (...a: unknown[]) => mockReplaceMember(...a),
}));

let mockOnline = true;
jest.mock('../src/features/inbox/useOnline', () => ({useOnline: () => mockOnline}));

const WS = 'ws-1';
const ME = 'me-1';
const BOT = 'bot-1';
const OLD_PATH = `/v1/workspaces/${WS}/members/${ME}/avatar/content?v=old`;
const NEW_PATH = `/v1/workspaces/${WS}/members/${ME}/avatar/content?v=new`;
const SHRUNK = 'file:///cache/s.jpg';

const member = (over: Partial<RosterMember> & {id: string; displayName: string}): RosterMember =>
  ({workspaceId: WS, kind: 'human', status: 'active', handle: over.id, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over}) as RosterMember;
const ROWS = (avatarUrl?: string) => [
  member({id: ME, displayName: '도윤', ...(avatarUrl ? {avatarUrl} : {})}),
  member({id: BOT, kind: 'agent', displayName: '닷츠', tagline: '송장과 재고를 맞춰 봐요', ownerHumanId: ME}),
];

const createLocale = () => createMobileLocaleController({port: {
  readPreference: () => 'system', writePreference: () => {},
  readDevice: () => ({languages: ['ko-KR'], timeZone: 'Asia/Seoul'}),
}});

let queryClient: QueryClient;
let ports: AvatarPhotoPorts;
let pickOutcome: AvatarPickOutcome;
const onSaved = jest.fn();
const onBack = jest.fn();

async function mount(rows = ROWS(), who: 'me' | 'bot' = 'me') {
  queryClient = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  queryClient.setQueryData(workspaceKeys.roster(WS), rows);
  // 서버 재조회는 이 시험의 관심이 아니다 — 먼저 바꾼 값이 남는지를 보려고 되읽기를 막는다.
  jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
  const id = who === 'me' ? ME : BOT;
  const view = render(
    <ThemeProvider>
      <MobileLocaleProvider createController={createLocale}>
        <QueryClientProvider client={queryClient}>
          <ProfileEditPage
            workspaceId={WS}
            memberId={id}
            mine={who === 'me'}
            name={rows.find(row => row.id === id)?.displayName ?? ''}
            directory={makeDirectory(rows)}
            backLabel="뒤로"
            onBack={onBack}
            onSaved={onSaved}
            ports={ports}
          />
        </QueryClientProvider>
      </MobileLocaleProvider>
    </ThemeProvider>,
  );
  await screen.findByTestId('profile-edit-page');
  return view;
}

const row = (id: string) => queryClient.getQueryData<RosterMember[]>(workspaceKeys.roster(WS))?.find(each => each.id === id);
const type = (text: string) => fireEvent.changeText(screen.getByTestId('profile-edit-name'), text);
const locked = (testID: string) => screen.getByTestId(testID).props.accessibilityState.disabled;
const save = () => act(async () => { fireEvent.press(screen.getByTestId('profile-edit-save')); });
/** 얼굴 → 메뉴의 한 줄. iOS 가 「메뉴가 다 내려갔다」고 알린 뒤에야 고르기 창이 뜬다. */
async function pick(rowID: string) {
  fireEvent.press(screen.getByTestId('profile-edit-face'));
  fireEvent.press(screen.getByTestId(rowID));
  await act(async () => { screen.UNSAFE_queryAllByType(Modal).forEach(modal => modal.props.onDismiss?.()); });
}

let releaseMotion: (() => void) | null = null;
beforeEach(async () => {
  releaseMotion = await pinReduceMotion(true);
  mockOnline = true;
  mockSameAccount = true;
  for (const mock of [onSaved, onBack, mockReplaceMember]) mock.mockReset();
  pickOutcome = {kind: 'picked', uri: 'file:///cache/p.jpg', width: 800, height: 800};
  ports = {
    pick: jest.fn(async () => pickOutcome),
    shrink: jest.fn(async () => ({uri: SHRUNK, width: 512, height: 512})),
    sizeOf: jest.fn(() => 50_000),
    put: jest.fn(async () => ({ok: true})),
    discard: jest.fn(),
    seed: jest.fn(),
    cameraAvailable: jest.fn(() => true),
  };
  mockRename.mockReset().mockImplementation(async (_ws: string, displayName: string) => ({id: ME, workspaceId: WS, kind: 'human', displayName, handle: ME}));
  mockRenameAgent.mockReset().mockImplementation(async (_ws: string, id: string, displayName: string) => ({id, workspaceId: WS, kind: 'agent', displayName, handle: id}));
  mockCreate.mockReset().mockResolvedValue({id: 'media-new', status: 'pending', uploadUrl: 'https://drive.example/cap'});
  mockComplete.mockReset().mockResolvedValue({id: 'media-new', memberId: ME, status: 'ready', avatarUrl: NEW_PATH});
  mockRemove.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  releaseMotion?.();
  jest.restoreAllMocks();
});

describe('이름', () => {
  it('고치기 전과 빈 이름은 저장이 쉬고, 고치면 명부와 세션이 함께 바뀌고 돌아간다', async () => {
    await mount();
    expect(locked('profile-edit-save')).toBe(true);
    type('   ');
    expect(locked('profile-edit-save')).toBe(true);
    type('  도윤 (배송) ');
    expect(locked('profile-edit-save')).toBe(false);
    await save();
    expect(mockRename).toHaveBeenCalledWith(WS, '도윤 (배송)');
    expect(row(ME)?.displayName).toBe('도윤 (배송)');
    // 설정의 이름과 로그인된 계정 목록은 세션을 읽는다.
    expect(mockReplaceMember).toHaveBeenCalledWith(expect.objectContaining({id: ME, displayName: '도윤 (배송)'}));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('저장하는 동안 단추와 칸이 잠기고 두 번 보내지 않는다', async () => {
    let finish: (value: unknown) => void = () => {};
    mockRename.mockImplementation(() => new Promise(resolve => (finish = resolve)));
    await mount();
    type('도윤 (배송)');
    await save();
    await save();
    expect(screen.getByTestId('profile-edit-save').props.accessibilityState).toMatchObject({busy: true, disabled: true});
    expect(locked('profile-edit-name')).toBe(true);
    expect(mockRename).toHaveBeenCalledTimes(1);
    await act(async () => finish({id: ME, workspaceId: WS, kind: 'human', displayName: '도윤 (배송)', handle: ME}));
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('저장하지 못하면 쓰던 값이 남고 「다시」가 같은 것을 보낸다', async () => {
    mockRename.mockRejectedValueOnce(new ApiError(500, 'x'));
    await mount();
    type('도윤 (배송)');
    await save();
    expect(screen.getByTestId('profile-edit-failure')).toHaveTextContent(/저장하지 못했어요/);
    expect(screen.getByTestId('profile-edit-name').props.value).toBe('도윤 (배송)');
    expect(onBack).not.toHaveBeenCalled();
    // 웹의 같은 자리와 같은 주황이다(확정 시안 3장 A).
    expect(StyleSheet.flatten(screen.getByText('다시').props.style).color).toBe(lightPalette.accentText);
    await act(async () => { fireEvent.press(screen.getByTestId('profile-edit-again')); });
    expect(mockRename).toHaveBeenLastCalledWith(WS, '도윤 (배송)');
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('겹치는 이름은 까닭을 말하고 「다시」를 내밀지 않는다', async () => {
    mockRename.mockRejectedValueOnce(new ApiError(409, 'display name is already in use'));
    await mount();
    type('닷츠');
    await save();
    expect(screen.getByTestId('profile-edit-failure')).toHaveTextContent(/다른 이름으로 적어 주세요/);
    expect(screen.queryByTestId('profile-edit-again')).toBeNull();
  });

  it('오프라인이면 저장만 쉰다 — 쓰는 것은 된다', async () => {
    mockOnline = false;
    await mount();
    type('도윤 (배송)');
    expect(screen.getByTestId('profile-edit-name').props.value).toBe('도윤 (배송)');
    expect(locked('profile-edit-save')).toBe(true);
    await save();
    expect(mockRename).not.toHaveBeenCalled();
  });

  it('답이 오기 전에 장이 걷히면 저장된 것은 반영하고 어디로도 데려가지 않는다', async () => {
    let finish: (value: unknown) => void = () => {};
    mockRename.mockImplementation(() => new Promise(resolve => (finish = resolve)));
    const view = await mount();
    type('도윤 (배송)');
    await save();
    view.unmount();
    await act(async () => finish({id: ME, workspaceId: WS, kind: 'human', displayName: '도윤 (배송)', handle: ME}));
    expect(row(ME)?.displayName).toBe('도윤 (배송)');
    expect(onSaved).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
  });

  it('답이 오기 전에 다른 계정으로 옮겨 갔으면 명부도 세션도 건드리지 않는다', async () => {
    await mount();
    type('도윤 (배송)');
    mockSameAccount = false;
    await save();
    expect(row(ME)?.displayName).toBe('도윤');
    expect(mockReplaceMember).not.toHaveBeenCalled();
  });
});

describe('사진', () => {
  it('고른 사진은 먼저 보이기만 하고, 저장을 눌러야 정보를 지운 그 파일이 올라간다', async () => {
    await mount();
    await pick('profile-edit-library');
    expect(ports.pick).toHaveBeenCalledWith('library');
    expect(screen.getByTestId('profile-edit-picked', {includeHiddenElements: true}).props.source).toEqual({uri: SHRUNK});
    expect(mockCreate).not.toHaveBeenCalled();
    await save();
    // 올라가는 것은 고른 원본이 아니라 다시 쓴 파일이다(위치와 촬영 정보 없음).
    expect(ports.put).toHaveBeenCalledWith('https://drive.example/cap', SHRUNK, 'image/jpeg');
    expect(row(ME)?.avatarUrl).toBe(NEW_PATH);
    expect(mockRename).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('이름은 됐고 사진만 못 올렸으면 「다시」는 사진만 보낸다', async () => {
    (ports.put as jest.Mock).mockResolvedValueOnce({ok: false});
    await mount();
    type('도윤 (배송)');
    await pick('profile-edit-library');
    await save();
    expect(row(ME)?.displayName).toBe('도윤 (배송)');
    expect(screen.getByTestId('profile-edit-failure')).toHaveTextContent(/저장하지 못했어요/);
    expect(screen.getByTestId('profile-edit-picked', {includeHiddenElements: true})).toBeTruthy();
    await act(async () => { fireEvent.press(screen.getByTestId('profile-edit-again')); });
    expect(mockRename).toHaveBeenCalledTimes(1);
    expect(ports.pick).toHaveBeenCalledTimes(1);
    expect(row(ME)?.avatarUrl).toBe(NEW_PATH);
  });

  it('지우기는 있을 때만 서고, 저장을 눌러야 지운다', async () => {
    const bare = await mount();
    fireEvent.press(screen.getByTestId('profile-edit-face'));
    expect(screen.queryByTestId('profile-edit-remove')).toBeNull();
    bare.unmount();
    await mount(ROWS(OLD_PATH));
    fireEvent.press(screen.getByTestId('profile-edit-face'));
    fireEvent.press(screen.getByTestId('profile-edit-remove'));
    expect(mockRemove).not.toHaveBeenCalled();
    await save();
    expect(mockRemove).toHaveBeenCalledWith(WS);
    expect(row(ME)).not.toHaveProperty('avatarUrl');
  });

  it('카메라를 못 여는 기기에는 「사진 찍기」가 없다', async () => {
    (ports.cameraAvailable as jest.Mock).mockReturnValue(false);
    await mount();
    fireEvent.press(screen.getByTestId('profile-edit-face'));
    expect(screen.queryByTestId('profile-edit-camera')).toBeNull();
    expect(screen.getByTestId('profile-edit-library')).toBeTruthy();
  });

  it('취소하면 아무것도 바뀌지 않는다. 거절된 권한은 「설정 열기」로 잇는다', async () => {
    const open = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
    pickOutcome = {kind: 'cancelled'};
    await mount();
    await pick('profile-edit-library');
    expect(locked('profile-edit-save')).toBe(true);
    expect(screen.queryByTestId('profile-edit-failure')).toBeNull();
    pickOutcome = {kind: 'denied'};
    await pick('profile-edit-camera');
    expect(screen.getByTestId('profile-edit-failure')).toHaveTextContent(/카메라 접근이 꺼져 있어요/);
    fireEvent.press(screen.getByTestId('profile-edit-open-settings'));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('저장하지 않고 나가면 고른 파일을 지운다. 올리는 중이면 끝난 뒤에 지운다', async () => {
    const first = await mount();
    await pick('profile-edit-library');
    first.unmount();
    expect(ports.discard).toHaveBeenCalledWith(SHRUNK);

    let finish: (value: {ok: boolean}) => void = () => {};
    (ports.put as jest.Mock).mockImplementation(() => new Promise(resolve => (finish = resolve)));
    const second = await mount();
    await pick('profile-edit-library');
    await save();
    (ports.discard as jest.Mock).mockClear();
    second.unmount();
    expect(ports.discard).not.toHaveBeenCalled();
    await act(async () => finish({ok: false}));
    await waitFor(() => expect(ports.discard).toHaveBeenCalledWith(SHRUNK));
  });
});

describe('내 비서', () => {
  it('이름만 고친다 — 얼굴은 눌리지 않고 한 줄 소개는 보이기만 한다', async () => {
    await mount(ROWS(), 'bot');
    expect(screen.getByTestId('profile-edit-face').props.accessibilityRole).toBeUndefined();
    expect(screen.queryByTestId('profile-edit-face-badge')).toBeNull();
    expect(screen.getByTestId('profile-edit-tagline')).toHaveTextContent(/송장과 재고를 맞춰 봐요/);
    type('닷츠 (재고)');
    await save();
    expect(mockRenameAgent).toHaveBeenCalledWith(WS, BOT, '닷츠 (재고)');
    expect(mockRename).not.toHaveBeenCalled();
    expect(row(BOT)?.displayName).toBe('닷츠 (재고)');
    // 내 세션의 이름은 비서의 이름이 되지 않는다.
    expect(mockReplaceMember).not.toHaveBeenCalled();
  });
});
