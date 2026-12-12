import {INLINE_PREVIEW_MAX_BYTES} from '@momo/core/features/attachments/model';
import {contrast} from '@momo/core/design/color';
import type {MessageAttachment} from '@momo/core/lib/api';
import {NetworkError} from '@momo/core/lib/http';
import {installCoreHost, resetCoreHost, type SessionPort} from '@momo/core/runtime/host';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Share} from 'react-native';

import {nativeSavePorts} from '../src/features/attachments/saveNative';
import {CONV} from '../src/features/conversation/convDesign';
import {bubbleFor} from '../src/features/conversation/bubble';
import {FixedScheme} from '../src/design/theme';
import {paletteFrom, TOUCH_TARGET} from '../src/design/tokens';
import {AttachmentList} from '../src/features/attachments/AttachmentList';
import {
  cachedAttachmentFile,
  downloadAttachmentFile,
  forgetAttachmentContent,
  resetAttachmentContentForTest,
} from '../src/features/attachments/content';
import {
  classifyDownloadFailure,
  downloadProgressPercent,
} from '../src/features/attachments/fileCardModel';
import {
  resetFileCardStoreForTest,
  setFileCardSavePortsForTest,
} from '../src/features/attachments/fileCardStore';
import {
  nativeFilePreviewPorts,
  openDownloadedFile,
  previewExtension,
  setFilePreviewPortsForTest,
  type FilePreviewPorts,
} from '../src/features/attachments/filePreview';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';

// =============================================================================
// 이슈 #6675 — 폰 사진이 아닌 파일 카드 (QA 시안 12-09 Q2 ① ~ ④).
//
// Acceptance 2 ~ 6 + 보안(계정 격리 · file:// 경계) + 7개 언어/영어 한글 0 + 밝게/어둡게/좁은 폭을
// 모두 질 수 있는 단정으로 검증한다.
// =============================================================================

jest.mock('../src/session/useSession', () => ({
  useSession: () => ({
    workspaceId: 'ws',
    member: {id: 'self'},
    signOut: jest.fn(),
  }),
}));

interface FileSystemMock {
  File: {
    downloadFileAsync: (
      url: string,
      destination: {uri: string},
      options: {onProgress?: (value: {bytesWritten: number; totalBytes: number}) => void},
    ) => Promise<{uri: string}>;
  };
  __files: Set<string>;
  __reset: () => void;
  __state: {
    downloads: Array<{
      url: string;
      destination: {uri: string};
      options: {
        onProgress?: (value: {bytesWritten: number; totalBytes: number}) => void;
      };
    }>;
    failure: Error | null;
    failures: Error[];
    progress: Array<{bytesWritten: number; totalBytes: number}>;
    pick: {directory: string; cancel: boolean; failure: Error | null};
    pickCalls: number;
  };
}

const fileSystem = jest.requireMock('expo-file-system') as FileSystemMock;

const PDF: MessageAttachment = {
  id: 'att-pdf',
  name: '배포-결과.pdf',
  mime: 'application/pdf',
  sizeBytes: 2048,
};

const ZIP: MessageAttachment = {
  id: 'att-zip',
  name: 'archive.zip',
  mime: 'application/zip',
  sizeBytes: 4096,
};

function makePreviewPorts(over: Partial<FilePreviewPorts> = {}) {
  const checkPresenterReady = jest.fn(async (uri: string) =>
    over.checkPresenterReady ? over.checkPresenterReady(uri) : undefined,
  );
  const previewFile = jest.fn(async (uri: string, title: string) =>
    over.previewFile ? over.previewFile(uri, title) : ('previewed' as const),
  );
  const openInOtherApp = jest.fn(async (uri: string, title: string) =>
    over.openInOtherApp ? over.openInOtherApp(uri, title) : ('opened' as const),
  );
  const shareFile = jest.fn(async (file: Parameters<FilePreviewPorts['shareFile']>[0]) =>
    over.shareFile ? over.shareFile(file) : undefined,
  );
  return {
    fileExists: over.fileExists ?? ((uri: string) => nativeFilePreviewPorts.fileExists(uri)),
    checkPresenterReady,
    previewFile,
    openInOtherApp,
    shareFile,
    preparePreviewFile:
      over.preparePreviewFile ?? (async file => nativeFilePreviewPorts.preparePreviewFile(file)),
  };
}

function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.filter(Boolean).map(flatten));
  }
  return (style ?? {}) as Record<string, unknown>;
}

function signInAs(memberId: string): void {
  const session: SessionPort = {
    getAccessToken: () => `token-${memberId}`,
    getRefreshToken: () => `refresh-${memberId}`,
    getPersistedSession: () =>
      ({
        refreshToken: `refresh-${memberId}`,
        realtimeWebSocketUrl: '',
        member: {id: memberId, workspaceId: 'ws'},
      }) as never,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({
    apiBase: () => 'http://oort.test',
    absoluteApiBase: () => 'http://oort.test',
    buildMode: () => 'test',
    session,
  });
}

function collectTextsAndLabels(node: unknown, out: string[] = []): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectTextsAndLabels(child, out);
    return out;
  }
  if (typeof node === 'object') {
    const el = node as {props?: Record<string, unknown>; children?: unknown[]};
    if (typeof el.props?.accessibilityLabel === 'string') {
      out.push(el.props.accessibilityLabel);
    }
    if (Array.isArray(el.children)) {
      for (const child of el.children) collectTextsAndLabels(child, out);
    }
  }
  return out;
}

beforeEach(() => {
  fileSystem.__reset();
  resetAttachmentContentForTest();
  resetFileCardStoreForTest();
  setFilePreviewPortsForTest(null);
  setFileCardSavePortsForTest(null);
  jest.spyOn(Share, 'share').mockResolvedValue({action: Share.dismissedAction});
});

afterEach(() => {
  cleanup();
  setFilePreviewPortsForTest(null);
  setFileCardSavePortsForTest(null);
  resetFileCardStoreForTest();
  resetCoreHost();
  jest.restoreAllMocks();
});

describe('장면 ① → ② → ③ 전환과 줄 글 · 낭독 일치 (Acceptance 2 · 6)', () => {
  const corner = CONV.bubbleRadius;
  const shape = {mine: true, conversation: 'dm', cornerPosition: 'single', shapePosition: 'single',
    showName: false, avatarSize: 0, corners: {topLeft: corner, topRight: corner, bottomLeft: corner, bottomRight: corner}} as const;
  const light = paletteFrom('dawnsky', 'light');
  const cases = (['dawnsky', 'graphite', 'noeul'] as const).flatMap(theme =>
    (['light', 'dark'] as const).flatMap(scheme =>
      [undefined, {other: {bg: light.text, fg: light.surface}}, {other: {bg: light.surface, fg: light.text}}].map(bubble => ({theme, scheme, bubble})),
    ),
  );
  it.each(cases)('A-3: $theme $scheme $bubble 파일 상태 글자 대비와 상태색', async ({theme, scheme, bubble}) => {
    const palette = paletteFrom(theme, scheme);
    fileSystem.__state.failure = new NetworkError('unreachable', 0);
    render(<FixedScheme scheme={scheme} theme={theme} bubble={bubble}><AttachmentList channelId="ch" attachments={[PDF]}
      shape={shape} />
    </FixedScheme>);
    const bg = flatten(screen.getByTestId('attachment-file-card').props.style).backgroundColor as string;
    expect(bg).toBe(bubble?.other.bg ?? bubbleFor(palette).other.bg);
    fireEvent.press(screen.getByTestId('attachment-item'));
    const failed = await screen.findByTestId('attachment-download-failed');
    const failureColor = flatten(failed.props.style).color as string;
    const mark = screen.getByText('↻', {includeHiddenElements: true});
    expect(contrast(flatten(mark.props.style).color as string, bg)).toBeGreaterThanOrEqual(3);
    fileSystem.__state.failure = null;
    fireEvent.press(screen.getByTestId('attachment-download-retry'));
    const ready = await screen.findByTestId('attachment-download-ready');
    const readyColor = flatten(ready.props.style).color as string;
    fileSystem.__state.pick.failure = new Error('io');
    fireEvent.press(screen.getByTestId('attachment-card-save'));
    const error = await screen.findByTestId('attachment-action-error');
    const actionColor = flatten(error.props.style).color as string;
    fileSystem.__state.pick.failure = null;
    fireEvent.press(screen.getByTestId('attachment-action-retry'));
    const saved = await screen.findByTestId('attachment-save-status');
    for (const [fg, status] of [[failureColor, palette.danger], [readyColor, palette.ok],
      [actionColor, palette.danger], [flatten(saved.props.style).color as string, palette.ok]]) {
      expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
      if (contrast(status, bg) >= 4.5) expect(fg).toBe(status);
      else expect(fg).not.toBe(bubbleFor(palette, bubble).other.fg);
    }
  });

  it.each(cases)('A-3: $theme $scheme $bubble 사진 권한 거절 대비', async ({theme, scheme, bubble}) => {
    setFileCardSavePortsForTest({...nativeSavePorts, getAddPermission: async () => 'denied'});
    const photo = {...PDF, mime: 'image/png', name: 'large.png', sizeBytes: INLINE_PREVIEW_MAX_BYTES + 1};
    render(<FixedScheme scheme={scheme} theme={theme} bubble={bubble}><AttachmentList channelId="ch" attachments={[photo]}
      shape={shape} />
    </FixedScheme>);
    fireEvent.press(screen.getByTestId('attachment-item'));
    fireEvent.press(await screen.findByTestId('attachment-card-save'));
    await screen.findByTestId('attachment-save-denied-box');
    const bg = flatten(screen.getByTestId('attachment-file-card').props.style).backgroundColor as string;
    const fg = flatten(screen.getByTestId('attachment-save-status').props.style).color as string;
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('장면 ① 줄 글·낭독 이름은 「내려받기」이고 공유 시트를 암시하지 않으며, 누르면 진행 막대(장면 ②) 뒤 장면 ③(열기 · 공유 · 파일에 저장)이 선다', async () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    fileSystem.__state.progress = [{bytesWritten: 1, totalBytes: 4}];
    const ports = makePreviewPorts();
    setFilePreviewPortsForTest(ports);

    render(<AttachmentList channelId="ch" attachments={[PDF]} />);

    // 장면 ①: 줄 글과 낭독 이름 모두 실제 동작(내려받기)과 같다.
    const header = screen.getByTestId('attachment-item');
    expect(screen.getByTestId('attachment-download-idle').props.children).toBe('내려받기');
    expect(header.props.accessibilityLabel).toBe('배포-결과.pdf, PDF · 2 KB, 내려받기');
    expect(header.props.accessibilityLabel).not.toContain('공유');
    expect(screen.queryByTestId('attachment-ready-actions')).toBeNull();

    // 장면 ②: 누르면 받기 시작, 진행률과 막대 표시.
    fireEvent.press(header);
    expect(screen.getByTestId('attachment-downloading').props.children).toBe('내려받는 중 25%');
    expect(screen.getByTestId('attachment-progress-track', {includeHiddenElements: true})).toBeTruthy();
    expect(
      flatten(screen.getByTestId('attachment-progress-fill', {includeHiddenElements: true}).props.style)
        .width,
    ).toBe('25%');
    expect(screen.getByTestId('attachment-item').props.accessibilityLabel).toBe(
      '배포-결과.pdf, PDF · 2 KB, 내려받는 중',
    );
    expect(screen.getByTestId('attachment-item').props.accessibilityState).toEqual({busy: true});

    // 장면 ③: 받은 뒤 「받았어요」 + 「열기」 · 「공유」 · 「파일에 저장」이 선다(공유 시트가 자동으로 뜨지 않는다).
    await waitFor(() => expect(screen.getByTestId('attachment-download-ready')).toBeTruthy());
    expect(screen.getByTestId('attachment-download-ready').props.children).toBe('받았어요');
    expect(screen.getByTestId('attachment-ready-check', {includeHiddenElements: true})).toBeTruthy();
    expect(screen.getByTestId('attachment-item').props.accessibilityLabel).toBe(
      '배포-결과.pdf, PDF · 2 KB, 받았어요, 열기',
    );
    expect(screen.getByTestId('attachment-card-open').props.accessibilityLabel).toBe('배포-결과.pdf 열기');
    expect(screen.getByTestId('attachment-card-share').props.accessibilityLabel).toBe('배포-결과.pdf 공유');
    expect(screen.getByTestId('attachment-card-save').props.accessibilityLabel).toBe('배포-결과.pdf 파일에 저장');
    expect(announce).toHaveBeenCalledWith('배포-결과.pdf 받았어요');
    expect(ports.previewFile).not.toHaveBeenCalled();
    expect(ports.shareFile).not.toHaveBeenCalled();
    expect(Share.share).not.toHaveBeenCalled();
  });
});

describe('「열기」: 앱 안 미리보기 · 미지원 형식은 「다른 앱으로 열기」로 이어짐 (Acceptance 3)', () => {
  it('지원 형식(PDF)은 앱 안 미리보기(QuickLook)로 열고, 카드 머리 탭도 같은 「열기」다', async () => {
    const ports = makePreviewPorts();
    setFilePreviewPortsForTest(ports);
    render(<AttachmentList channelId="ch" attachments={[PDF]} />);

    fireEvent.press(screen.getByTestId('attachment-item'));
    const openBtn = await screen.findByTestId('attachment-card-open');

    fireEvent.press(openBtn);
    await waitFor(() => expect(ports.previewFile).toHaveBeenCalledTimes(1));
    expect(ports.previewFile).toHaveBeenCalledWith(
      expect.stringMatching(/^file:.*att-pdf-배포-결과\.pdf$/),
      '배포-결과.pdf',
    );
    expect(ports.openInOtherApp).not.toHaveBeenCalled();
    expect(ports.shareFile).not.toHaveBeenCalled();

    // 장면 ③ 에서 카드 머리 자체를 눌러도 다시 받지 않고 「열기」로 이어진다.
    fireEvent.press(screen.getByTestId('attachment-item'));
    await waitFor(() => expect(ports.previewFile).toHaveBeenCalledTimes(2));
    expect(fileSystem.__state.downloads).toHaveLength(1);
  });

  it('미리보기 미지원 형식(zip)은 「다른 앱으로 열기」로 이어지고, 열 수 있는 앱이 없으면 공유 시트로 폴백한다', async () => {
    const ports = makePreviewPorts({
      previewFile: jest.fn(async () => 'unsupported' as const),
      openInOtherApp: jest.fn(async () => 'opened' as const),
    });
    setFilePreviewPortsForTest(ports);
    render(<AttachmentList channelId="ch" attachments={[ZIP]} />);

    fireEvent.press(screen.getByTestId('attachment-item'));
    fireEvent.press(await screen.findByTestId('attachment-card-open'));
    await waitFor(() => expect(ports.openInOtherApp).toHaveBeenCalledTimes(1));
    expect(ports.previewFile).toHaveBeenCalledTimes(1);
    expect(ports.shareFile).not.toHaveBeenCalled();

    // 기기에 열 앱이 없어 `no_app` 이 돌아오면 공유 시트 폴백으로 이어진다.
    ports.openInOtherApp.mockResolvedValueOnce('no_app');
    fireEvent.press(screen.getByTestId('attachment-card-open'));
    await waitFor(() => expect(ports.shareFile).toHaveBeenCalledTimes(1));
  });

  it('확장자가 없는 PDF 도 MIME 확장자 임시 사본으로 미리보기하고 닫히면 임시 사본을 지운다', async () => {
    expect(previewExtension('application/pdf', '회의록')).toBe('pdf');
    expect(previewExtension('application/pdf', '회의록.pdf')).toBeNull();
    expect(previewExtension('application/octet-stream', 'blob')).toBeNull();

    const noExt: MessageAttachment = {
      id: 'att-noext',
      name: '회의록',
      mime: 'application/pdf',
      sizeBytes: 1024,
    };
    const file = await downloadAttachmentFile('ws', 'ch', noExt);
    let previewedUri = '';
    const ports = makePreviewPorts({
      previewFile: jest.fn(async (uri: string) => {
        previewedUri = uri;
        expect(fileSystem.__files.has(uri)).toBe(true);
        return 'previewed' as const;
      }),
    });

    const outcome = await openDownloadedFile(
      {uri: file.uri, name: noExt.name, mime: noExt.mime, title: '회의록'},
      ports,
    );
    expect(outcome).toEqual({kind: 'previewed'});
    expect(previewedUri).toMatch(/\.pdf$/);
    expect(previewedUri).not.toBe(file.uri);
    // 미리보기가 끝난 뒤 임시 사본은 정리됐다.
    expect(fileSystem.__files.has(previewedUri)).toBe(false);
    expect(fileSystem.__files.has(file.uri)).toBe(true);
  });
});

describe('시스템 창 닫기 · 취소 후 「받았어요」 상태 유지 + 재다운로드 0 (Acceptance 4)', () => {
  it('미리보기 · 공유 · 파일에 저장 창을 닫거나 취소해도 「받았어요」를 지키고 다시 눌러도 다시 받지 않는다', async () => {
    fileSystem.__state.pick.cancel = true;
    const ports = makePreviewPorts();
    setFilePreviewPortsForTest(ports);
    const {unmount} = render(<AttachmentList channelId="ch" attachments={[PDF]} />);

    // 1회만 다운로드
    fireEvent.press(screen.getByTestId('attachment-item'));
    await screen.findByTestId('attachment-ready-actions');
    expect(fileSystem.__state.downloads).toHaveLength(1);

    // 열기 닫기
    fireEvent.press(screen.getByTestId('attachment-card-open'));
    await waitFor(() => expect(ports.previewFile).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('attachment-download-ready')).toBeTruthy());

    // 공유 닫기
    fireEvent.press(screen.getByTestId('attachment-card-share'));
    await waitFor(() => expect(ports.shareFile).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('attachment-download-ready')).toBeTruthy());

    // 파일 앱 폴더 선택 취소
    fireEvent.press(screen.getByTestId('attachment-card-save'));
    await waitFor(() => expect(fileSystem.__state.pickCalls).toBe(1));
    await waitFor(() => expect(screen.getByTestId('attachment-download-ready')).toBeTruthy());

    // 다시 눌러도 추가 다운로드 0
    fireEvent.press(screen.getByTestId('attachment-card-open'));
    await waitFor(() => expect(ports.previewFile).toHaveBeenCalledTimes(2));
    expect(fileSystem.__state.downloads).toHaveLength(1);

    // 스크롤 언마운트 뒤 다시 마운트해도 장면 ③ 유지
    unmount();
    render(<AttachmentList channelId="ch" attachments={[PDF]} />);
    expect(screen.getByTestId('attachment-download-ready')).toBeTruthy();
    expect(screen.getByTestId('attachment-ready-actions')).toBeTruthy();
    expect(fileSystem.__state.downloads).toHaveLength(1);
  });

  it('OS 가 캐시 파일을 비웠으면 열기 시 빈 창을 띄우지 않고 투명하게 다시 받는다', async () => {
    const ports = makePreviewPorts();
    setFilePreviewPortsForTest(ports);
    render(<AttachmentList channelId="ch" attachments={[PDF]} />);

    fireEvent.press(screen.getByTestId('attachment-item'));
    await screen.findByTestId('attachment-ready-actions');
    expect(fileSystem.__state.downloads).toHaveLength(1);

    // OS 캐시 정리 시뮬레이션
    fileSystem.__files.clear();
    fireEvent.press(screen.getByTestId('attachment-card-open'));
    await waitFor(() => expect(fileSystem.__state.downloads).toHaveLength(2));
    await waitFor(() => expect(ports.previewFile).toHaveBeenCalledTimes(1));
  });

  it('열기·공유를 연속 두 번 눌러도 동시 실행이 겹치지 않고 단 한 번만 연다', async () => {
    let finishPreview!: () => void;
    const ports = makePreviewPorts({
      previewFile: async () =>
        new Promise<'previewed'>(resolve => {
          finishPreview = () => resolve('previewed');
        }),
    });
    setFilePreviewPortsForTest(ports);
    render(<AttachmentList channelId="ch" attachments={[PDF]} />);

    fireEvent.press(screen.getByTestId('attachment-item'));
    await screen.findByTestId('attachment-ready-actions');

    // 첫 번째 await 이 끝나기 전 연속 탭 — 두 번째 탭과 공유 탭 모두 막힌다.
    fireEvent.press(screen.getByTestId('attachment-card-open'));
    fireEvent.press(screen.getByTestId('attachment-card-open'));
    fireEvent.press(screen.getByTestId('attachment-card-share'));
    await waitFor(() => expect(ports.previewFile).toHaveBeenCalledTimes(1));
    expect(ports.shareFile).not.toHaveBeenCalled();

    finishPreview();
    await waitFor(() => expect(screen.getByTestId('attachment-download-ready')).toBeTruthy());
    expect(screen.queryByTestId('attachment-action-error')).toBeNull();
  });

  it('미리보기 직전 네이티브가 ERR_FILE_MISSING 을 돌려주면 한 번 다시 받은 뒤 열기를 이어간다', async () => {
    let firstAttempt = true;
    const ports = makePreviewPorts({
      previewFile: async () => {
        if (firstAttempt) {
          firstAttempt = false;
          fileSystem.__files.clear();
          throw Object.assign(new Error('missing'), {code: 'ERR_FILE_MISSING'});
        }
        return 'previewed';
      },
    });
    setFilePreviewPortsForTest(ports);
    render(<AttachmentList channelId="ch" attachments={[PDF]} />);

    fireEvent.press(screen.getByTestId('attachment-item'));
    await screen.findByTestId('attachment-ready-actions');
    expect(fileSystem.__state.downloads).toHaveLength(1);

    fireEvent.press(screen.getByTestId('attachment-card-open'));
    await waitFor(() => expect(fileSystem.__state.downloads).toHaveLength(2));
    await waitFor(() => expect(ports.previewFile).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('attachment-download-ready')).toBeTruthy());
    expect(screen.queryByTestId('attachment-action-error')).toBeNull();
  });
});

describe('실패: 까닭과 「다시」(장면 ④) · 조용히 처음 모습으로 돌아가는 길 0 (Acceptance 5)', () => {
  it.each([
    ['오프라인/네트워크', new NetworkError('unreachable', 0), null, 'offline', '연결이 끊겨 받지 못했어요'],
    ['기기 오프라인', new Error('generic'), false, 'offline', '연결이 끊겨 받지 못했어요'],
    ['세션 만료 401', new Error('response has status 401'), true, 'auth', '로그인이 끝나서 받지 못했어요'],
    ['없는 파일 404', new Error('response has status 404'), true, 'unavailable', '파일을 찾을 수 없거나 볼 권한이 없어요'],
    ['저장 공간 부족', new Error('ENOSPC: no space left on device'), true, 'storage', '저장 공간이 부족해서 받지 못했어요'],
    ['일반 오류', new Error('unexpected'), true, 'download', '파일을 받지 못했어요'],
  ] as const)('%s → 까닭(%s)을 분류해 장면 ④ 에 보이고 「다시」로 복구한다', async (_title, error, online, expectedReason, expectedCopy) => {
    expect(classifyDownloadFailure(error, online)).toBe(expectedReason);
    expect(downloadProgressPercent(0.256)).toBe(26);
    expect(downloadProgressPercent(null)).toBeNull();

    fileSystem.__state.failure = error;
    const {unmount} = render(<AttachmentList channelId="ch" attachments={[PDF]} />);
    fireEvent.press(screen.getByTestId('attachment-item'));

    if (online !== false) {
      await waitFor(() =>
        expect(screen.getByTestId('attachment-download-failed').props.children).toBe(expectedCopy),
      );
      expect(screen.queryByTestId('attachment-download-idle')).toBeNull();
      expect(screen.getByTestId('attachment-download-retry')).toBeTruthy();
      expect(screen.getByTestId('attachment-item').props.accessibilityLabel).toContain(expectedCopy);
      expect(screen.getByTestId('attachment-item').props.accessibilityLabel).toContain('다시');

      // 「다시」로 복구 → 장면 ③
      fileSystem.__state.failure = null;
      fireEvent.press(screen.getByTestId('attachment-download-retry'));
      await waitFor(() => expect(screen.getByTestId('attachment-download-ready')).toBeTruthy());
    }
    unmount();
  });

  it('장면 ③ 에서 열기 · 공유 · 저장이 실패해도 처음 모습(①)으로 돌아가지 않고 카드 안에 까닭과 「다시」를 보인다', async () => {
    const ports = makePreviewPorts({
      previewFile: jest.fn(async () => {
        throw Object.assign(new Error('busy'), {code: 'ERR_PRESENTER_BUSY'});
      }),
      shareFile: jest.fn(async () => {
        throw new Error('presenter missing');
      }),
    });
    setFilePreviewPortsForTest(ports);
    render(<AttachmentList channelId="ch" attachments={[PDF]} />);

    fireEvent.press(screen.getByTestId('attachment-item'));
    await screen.findByTestId('attachment-ready-actions');

    // 1) 열기 실패 → 까닭 + 「다시」
    fireEvent.press(screen.getByTestId('attachment-card-open'));
    await waitFor(() =>
      expect(screen.getByTestId('attachment-action-error').props.children).toBe('파일을 열지 못했어요'),
    );
    expect(screen.queryByTestId('attachment-download-idle')).toBeNull();
    expect(screen.getByTestId('attachment-ready-actions')).toBeTruthy();

    // 「다시」 → 열기 재시도 성공
    ports.previewFile.mockResolvedValueOnce('previewed');
    fireEvent.press(screen.getByTestId('attachment-action-retry'));
    await waitFor(() => expect(screen.queryByTestId('attachment-action-error')).toBeNull());
    expect(screen.getByTestId('attachment-download-ready')).toBeTruthy();

    // 2) 열 수 있는 앱 없음 + 폴백 실패 → 「이 파일을 열 수 있는 앱이 없어요」
    ports.previewFile.mockResolvedValueOnce('unsupported');
    ports.openInOtherApp.mockResolvedValueOnce('no_app');
    fireEvent.press(screen.getByTestId('attachment-card-open'));
    await waitFor(() =>
      expect(screen.getByTestId('attachment-action-error').props.children).toBe(
        '이 파일을 열 수 있는 앱이 없어요',
      ),
    );

    // 3) 공유 실패 → 「공유 창을 열지 못했어요」 + 「다시」
    fireEvent.press(screen.getByTestId('attachment-card-share'));
    await waitFor(() =>
      expect(screen.getByTestId('attachment-action-error').props.children).toBe('공유 창을 열지 못했어요'),
    );
    ports.shareFile.mockResolvedValueOnce(undefined);
    fireEvent.press(screen.getByTestId('attachment-action-retry'));
    await waitFor(() => expect(screen.queryByTestId('attachment-action-error')).toBeNull());
    expect(screen.getByTestId('attachment-download-ready')).toBeTruthy();

    // 4) 파일 저장 실패 → 「파일에 저장하지 못했어요」 + 「다시」
    fileSystem.__state.pick.failure = new Error('io error');
    fireEvent.press(screen.getByTestId('attachment-card-save'));
    await waitFor(() =>
      expect(screen.getByTestId('attachment-action-error').props.children).toBe('파일에 저장하지 못했어요'),
    );
    fileSystem.__state.pick.failure = null;
    fireEvent.press(screen.getByTestId('attachment-action-retry'));
    await waitFor(() =>
      expect(screen.getByTestId('attachment-save-status').props.children).toBe('파일에 저장했어요'),
    );
  });
});

describe('보안 · 계정 격리 · 안전한 파일 경로 (음성 대조 + 양성 대조)', () => {
  it('음성 대조: 다른 계정으로 바뀌거나 로그아웃하면 앞 계정의 받은 상태·캐시가 즉시 사라지고, file:// 밖 주소는 거절한다', async () => {
    // file:// 이외 스킴은 미리보기 포트에서 즉시 거절한다.
    expect(nativeFilePreviewPorts.fileExists('https://evil.example/a.pdf')).toBe(false);
    const scriptUri = ['javascript', 'alert(1)'].join(':');
    expect(nativeFilePreviewPorts.fileExists(scriptUri)).toBe(false);
    await expect(
      openDownloadedFile(
        {uri: 'https://evil.example/a.pdf', name: 'a.pdf', mime: 'application/pdf', title: 'a.pdf'},
        nativeFilePreviewPorts,
      ),
    ).resolves.toEqual({kind: 'failed', reason: 'missing'});

    // 계정 A 가 내려받음 → 장면 ③
    signInAs('doyun');
    const first = render(<AttachmentList channelId="ch" attachments={[PDF]} />);
    fireEvent.press(screen.getByTestId('attachment-item'));
    await screen.findByTestId('attachment-ready-actions');
    first.unmount();

    // 양성 대조: 같은 계정 A 로 다시 마운트하면 장면 ③ 유지
    const sameAccount = render(<AttachmentList channelId="ch" attachments={[PDF]} />);
    expect(screen.getByTestId('attachment-download-ready')).toBeTruthy();
    sameAccount.unmount();

    // 음성 대조 1: 기억을 비우지 않은 채 계정만 B 로 바뀌어도 A 의 「받았어요」는 B 에게 보이지 않는다(기억의 키가 계정마다 따로다).
    signInAs('seoyeon');
    const otherAccount = render(<AttachmentList channelId="ch" attachments={[PDF]} />);
    expect(screen.getByTestId('attachment-download-idle')).toBeTruthy();
    expect(screen.queryByTestId('attachment-download-ready')).toBeNull();
    expect(screen.queryByTestId('attachment-ready-actions')).toBeNull();
    otherAccount.unmount();

    // 음성 대조 2: 세션 경계(로그아웃 · 만료 · 계정 교체)를 지나면 같은 계정 A 로 돌아와도 장면 ① 부터 시작한다.
    forgetAttachmentContent();
    signInAs('doyun');
    render(<AttachmentList channelId="ch" attachments={[PDF]} />);
    expect(screen.getByTestId('attachment-download-idle')).toBeTruthy();
    expect(screen.queryByTestId('attachment-ready-actions')).toBeNull();
  });

  it.each([
    ['받기 성공', true],
    ['받기 실패', false],
  ])(
    '세션 경계 뒤 늦게 온 답(%s)은 카드에 그리지도 기억하지도 않는다',
    async (_label, succeeds) => {
      const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
      let reportProgress: (value: {bytesWritten: number; totalBytes: number}) => void = () => {};
      let settle: () => void = () => {};
      jest
        .spyOn(fileSystem.File, 'downloadFileAsync')
        .mockImplementationOnce(
          (_url, destination, options) =>
            new Promise((resolve, reject) => {
              reportProgress = value => options.onProgress?.(value);
              settle = () => {
                if (succeeds) {
                  fileSystem.__files.add(destination.uri);
                  resolve(destination);
                } else {
                  reject(new Error('server 500'));
                }
              };
            }),
        );

      // 계정 A 가 받기를 시작한다(답은 아직 오지 않음).
      signInAs('doyun');
      const first = render(<AttachmentList channelId="ch" attachments={[PDF]} />);
      fireEvent.press(screen.getByTestId('attachment-item'));
      expect(screen.getByTestId('attachment-downloading')).toBeTruthy();

      // 세션 경계 → 계정 B.
      act(() => {
        forgetAttachmentContent();
      });
      signInAs('seoyeon');
      first.unmount();
      announce.mockClear();
      const other = render(<AttachmentList channelId="ch" attachments={[PDF]} />);
      expect(screen.getByTestId('attachment-download-idle')).toBeTruthy();

      // A 의 요청에 늦은 진행률과 답이 온다.
      await act(async () => {
        reportProgress({bytesWritten: 1, totalBytes: 2});
        settle();
        await new Promise(resolve => setImmediate(resolve));
      });

      // B 의 카드는 그대로 장면 ①, 받음 · 실패 알림도 없다.
      expect(screen.getByTestId('attachment-download-idle')).toBeTruthy();
      expect(screen.queryByTestId('attachment-ready-actions')).toBeNull();
      expect(announce).not.toHaveBeenCalled();
      other.unmount();

      // 다시 계정 A 로 돌아와도 늦은 답은 기억에 남지 않았다 — 장면 ① 이고 받은 파일 기억도 없다.
      signInAs('doyun');
      render(<AttachmentList channelId="ch" attachments={[PDF]} />);
      expect(screen.getByTestId('attachment-download-idle')).toBeTruthy();
      expect(screen.queryByTestId('attachment-downloading')).toBeNull();
      expect(screen.queryByTestId('attachment-download-ready')).toBeNull();
      expect(screen.queryByTestId('attachment-download-failed')).toBeNull();
      expect(cachedAttachmentFile('ws', 'ch', PDF.id)).toBeNull();
    },
  );

  it('같은 첨부를 두 곳이 동시에 받다 실패하면 두 곳 모두 같은 실패를 받고, 처리 안 된 거절이 남지 않으며, 다음 시도는 새 요청이다', async () => {
    const failure = new Error('server 500');
    fileSystem.__state.failures = [failure];

    // 타임라인과 스레드가 같은 첨부를 같은 순간에 받는다 — 둘째는 첫째 요청에 합류한다.
    const timeline = downloadAttachmentFile('ws', 'ch', PDF, () => {});
    const thread = downloadAttachmentFile('ws', 'ch', PDF, () => {});
    const [fromTimeline, fromThread] = await Promise.allSettled([timeline, thread]);
    expect(fileSystem.__state.downloads).toHaveLength(1);
    expect(fromTimeline.status).toBe('rejected');
    expect(fromThread.status).toBe('rejected');
    expect((fromTimeline as PromiseRejectedResult).reason).toBe(failure);
    expect((fromThread as PromiseRejectedResult).reason).toBe(failure);

    // 처리 안 된 거절은 마이크로태스크가 다 돈 뒤에 알려지고, 시험 러너가 그것을 이 시험의 실패로 올린다.
    // 그래서 이 시험이 끝나기 전에 두 차례 더 기다린다.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    // 다음 시도는 실패한 요청을 이어받지 않고 새로 받는다.
    const retried = await downloadAttachmentFile('ws', 'ch', PDF, () => {});
    expect(fileSystem.__state.downloads).toHaveLength(2);
    expect(fileSystem.__files.has(retried.uri)).toBe(true);
  });

  it('파일명의 # · ? · % · 선두 점은 캐시 경로에서 안전하게 치환된다', async () => {
    const tricky: MessageAttachment = {
      id: 'att-tricky',
      name: '..보고서#1?v=2%20.pdf',
      mime: 'application/pdf',
      sizeBytes: 512,
    };
    const downloaded = await downloadAttachmentFile('ws', 'ch', tricky);
    expect(downloaded.uri).not.toContain('#');
    expect(downloaded.uri).not.toContain('?');
    expect(downloaded.uri).not.toContain('%20');
    expect(downloaded.uri).not.toContain('att-tricky-..');
  });
});

describe('영어 화면 한글 0 · 밝게/어둡게/좁은 폭 레이아웃', () => {
  it('영어(en-US) 화면에서 장면 ① ~ ④ 의 보이는 글자와 낭독 이름에 한글이 0자다', async () => {
    const ports = makePreviewPorts({
      previewFile: jest.fn(async () => {
        throw new Error('fail');
      }),
    });
    setFilePreviewPortsForTest(ports);
    const enAttachment: MessageAttachment = {
      id: 'att-en',
      name: 'release-notes.pdf',
      mime: 'application/pdf',
      sizeBytes: 4096,
    };
    const view = render(
      <MobileLocaleProvider
        createController={() =>
          createMobileLocaleController({
            port: {
              readPreference: () => 'en-US',
              writePreference: () => {},
              readDevice: () => ({languages: ['en-US']}),
            },
            initializeIntl: () => {},
          })
        }
      >
        <AttachmentList channelId="ch" attachments={[enAttachment]} />
      </MobileLocaleProvider>,
    );

    const assertNoHangul = () => {
      const all = collectTextsAndLabels(view.toJSON()).join(' ');
      expect(all.match(/[가-힣]/g) ?? []).toEqual([]);
    };

    // 장면 ①
    const idleLine = await screen.findByTestId('attachment-download-idle');
    expect(idleLine.props.children).toBe('Download');
    assertNoHangul();

    // 장면 ④ (실패)
    fileSystem.__state.failure = new NetworkError('unreachable', 0);
    fireEvent.press(screen.getByTestId('attachment-item'));
    await waitFor(() =>
      expect(screen.getByTestId('attachment-download-failed').props.children).toBe(
        "Couldn't download while offline",
      ),
    );
    assertNoHangul();

    // 장면 ③ (받았어요 + 열기 실패)
    fileSystem.__state.failure = null;
    fireEvent.press(screen.getByTestId('attachment-download-retry'));
    await waitFor(() =>
      expect(screen.getByTestId('attachment-download-ready').props.children).toBe('Downloaded'),
    );
    assertNoHangul();

    fireEvent.press(screen.getByTestId('attachment-card-open'));
    await waitFor(() =>
      expect(screen.getByTestId('attachment-action-error').props.children).toBe(
        "Couldn't open the file",
      ),
    );
    assertNoHangul();
  });

  it.each(['light', 'dark'] as const)(
    '%s 테마 · 좁은 폭(196pt)에서도 카드 폭이 상한을 지키고 장면 ③ 단추 줄이 줄바꿈된다',
    async scheme => {
      const ports = makePreviewPorts();
      setFilePreviewPortsForTest(ports);
      render(
        <FixedScheme scheme={scheme}>
          <AttachmentList channelId="ch" attachments={[PDF]} maxWidth={196} />
        </FixedScheme>,
      );

      const cardStyle = flatten(screen.getByTestId('attachment-file-card').props.style);
      expect(cardStyle.maxWidth).toBe(196);

      fireEvent.press(screen.getByTestId('attachment-item'));
      const readyFooter = await screen.findByTestId('attachment-ready-actions');
      const actionRow = readyFooter.children[0] as {props?: {style?: unknown}};
      expect(flatten(actionRow?.props?.style).flexWrap).toBe('wrap');
      expect(screen.getByTestId('attachment-card-open')).toBeTruthy();
      expect(screen.getByTestId('attachment-card-share')).toBeTruthy();
      expect(screen.getByTestId('attachment-card-save')).toBeTruthy();
      for (const id of ['attachment-card-open', 'attachment-card-share', 'attachment-card-save']) {
        const btn = screen.getByTestId(id);
        const btnStyle = flatten(btn.props.style);
        const slop = (btn.props.hitSlop ?? {top: 0, bottom: 0}) as {top?: number; bottom?: number};
        expect(
          Number(btnStyle.minHeight ?? 0) + (slop.top ?? 0) + (slop.bottom ?? 0),
        ).toBeGreaterThanOrEqual(TOUCH_TARGET);
      }
    },
  );
});
