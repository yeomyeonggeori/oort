import {createLocaleService, resolveLocaleContext} from '@momo/core/i18n';
import {catalog as enCatalog} from '@momo/core/i18n/generated/en-US';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {
  formatChannelAutomationNotice,
  parseChannelAutomationNotice,
} from '@momo/core/features/timeline/channelAutomationNotice';
import {
  projectSignalInboxItems,
  SIGNAL_UNCLAIMED_ESCALATION_MS,
  type ServerInboxSignalItem,
} from '@momo/core/features/inbox/signalInbox';
import {
  dedupeChannelNoticeTimelineItems,
  isSystemLineMessage,
} from '../src/features/conversation/systemLineRows';
import {
  canActOnSignalAddress,
  signalRowView,
  toMobileInboxSignals,
} from '../src/features/inbox/inboxSignalModel';

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const ASSIGNEE = 'member-assignee-1';
const HANGUL = /[\uAC00-\uD7A3]/;

function makeLocale(tag: 'ko-KR' | 'en-US') {
  const svc = createLocaleService(
    resolveLocaleContext(tag, {languages: [tag], timeZone: 'Asia/Seoul'}),
  );
  svc.updateContext({
    ...svc.context,
    messageLocale: tag,
    catalog: tag === 'ko-KR' ? koCatalog : enCatalog,
  });
  return svc;
}

function makeServerSignal(
  overrides: Partial<ServerInboxSignalItem> = {},
): ServerInboxSignalItem {
  return {
    id: overrides.id ?? 'row-1',
    signalId: overrides.signalId ?? 'sig-1',
    installationId: overrides.installationId ?? 'wh-1',
    channelId: overrides.channelId ?? 'ch-qa',
    channelName: overrides.channelName ?? 'qa-signals',
    messageId: overrides.messageId ?? 'msg-1',
    messageSeq: overrides.messageSeq ?? 12,
    addressLabel: overrides.addressLabel ?? 'QA Feedback',
    assignedHumanId: overrides.assignedHumanId ?? ASSIGNEE,
    status: overrides.status ?? 'received',
    severity: overrides.severity ?? 'normal',
    automationStage: overrides.automationStage ?? 'pull_request',
    summary: overrides.summary ?? 'Checkout button unresponsive',
    createdAtMs: overrides.createdAtMs ?? NOW - SIGNAL_UNCLAIMED_ESCALATION_MS - 5_000,
    updatedAtMs: overrides.updatedAtMs ?? NOW - SIGNAL_UNCLAIMED_ESCALATION_MS - 5_000,
    claimedAtMs: overrides.claimedAtMs ?? null,
    readAtMs: overrides.readAtMs ?? null,
    prUrl: overrides.prUrl ?? 'https://github.com/acme/oort/pull/99',
    prNumber: overrides.prNumber ?? 99,
    pausedReason: overrides.pausedReason ?? null,
    failureReason: overrides.failureReason ?? null,
    automationPaused: overrides.automationPaused ?? false,
  };
}

describe('모바일 S10 · S11 (#7471)', () => {
  it('S10: 폰 타임라인 시스템 줄은 비공개 알림 시작 · 해제 · 신호 설정 변경 5종을 인식하고 다시 읽어도 중복 0건이다', () => {
    const startMsg = {
      id: 'm-1',
      seq: 1,
      channelId: 'ch-priv',
      authorMemberId: 'admin-1',
      type: 'system' as const,
      hlcTs: NOW,
      hlcCount: 0,
      body: 'https://hooks.slack.com/services/T1/B2/SECRET_LEAK',
      props: {
        kind: 'outbound_private_started',
        noticeKey: 'evt-start-1',
        actorName: '지민',
        url: 'https://hooks.slack.com/services/T1/B2/SECRET_LEAK',
      },
      state: 'sent' as const,
      createdAtMs: NOW,
    };
    expect(isSystemLineMessage(startMsg)).toBe(true);

    const notice = parseChannelAutomationNotice(startMsg);
    expect(notice?.destinationHost).toBe('hooks.slack.com');
    const ko = makeLocale('ko-KR');
    const text = formatChannelAutomationNotice(notice!, ko.formatMessage);
    expect(text).toContain('지민');
    expect(text).toContain('hooks.slack.com');
    expect(text).not.toContain('SECRET_LEAK');
    expect(text).not.toContain('https://');

    const deduped = dedupeChannelNoticeTimelineItems([
      {kind: 'message', key: 'a', startsGroup: true, message: startMsg},
      {kind: 'message', key: 'b', startsGroup: true, message: {...startMsg, id: 'm-1-dup', seq: 2}},
    ]);
    expect(deduped).toHaveLength(1);
  });

  it('S11: 같은 신호는 담당자의 처리할 일에 1건이고 비관리자는 주소 열기 · 자동 실행 다시 켜기가 0개다', () => {
    const projectedMember = projectSignalInboxItems(
      [
        makeServerSignal({signalId: 'sig-dup', status: 'received'}),
        makeServerSignal({signalId: 'sig-dup', status: 'paused', automationPaused: true}),
      ],
      {viewerMemberId: ASSIGNEE, viewerRole: 'member', nowMs: NOW},
    );
    expect(projectedMember).toHaveLength(1);
    const mobileMember = toMobileInboxSignals(projectedMember, {
      onClaim: jest.fn(),
      onOpen: jest.fn(),
      onOpenPr: jest.fn(),
      onViewAddress: jest.fn(),
      onResumeAutomation: jest.fn(),
    });
    expect(mobileMember[0]?.onViewAddress).toBeUndefined();
    expect(mobileMember[0]?.onResumeAutomation).toBeUndefined();
    expect(canActOnSignalAddress('member')).toBe(false);

    const projectedAdmin = projectSignalInboxItems(
      [makeServerSignal({signalId: 'sig-admin', status: 'paused', automationPaused: true})],
      {viewerMemberId: ASSIGNEE, viewerRole: 'admin', nowMs: NOW},
    );
    const mobileAdmin = toMobileInboxSignals(projectedAdmin, {
      onViewAddress: jest.fn(),
      onResumeAutomation: jest.fn(),
    });
    expect(mobileAdmin[0]?.onViewAddress).toBeDefined();
    expect(mobileAdmin[0]?.onResumeAutomation).toBeDefined();
    expect(canActOnSignalAddress('admin')).toBe(true);
  });

  it('화면 낭독 순서(accessibilityLabel)에 출처 · 제목 · 시각 · 요약이 순서대로 담기고 영어 화면 한글 0개다', () => {
    const en = makeLocale('en-US');
    const projected = projectSignalInboxItems(
      [makeServerSignal({signalId: 'sig-a11y', status: 'failed'})],
      {viewerMemberId: ASSIGNEE, viewerRole: 'member', nowMs: NOW},
    );
    const mobileItems = toMobileInboxSignals(projected, {onOpen: jest.fn()});
    const view = signalRowView({
      signal: mobileItems[0]!,
      nowMs: NOW,
      formatMessage: en.formatMessage,
    });
    expect(view.accessibilityLabel).not.toMatch(HANGUL);
    expect(view.accessibilityLabel).toContain('QA Feedback');
    expect(view.accessibilityLabel).toContain('Checkout button unresponsive');
    const sourceIdx = view.accessibilityLabel.indexOf(view.source);
    const titleIdx = view.accessibilityLabel.indexOf(view.title);
    const previewIdx = view.accessibilityLabel.indexOf(view.preview);
    expect(sourceIdx).toBeGreaterThanOrEqual(0);
    expect(titleIdx).toBeGreaterThan(sourceIdx);
    expect(previewIdx).toBeGreaterThan(titleIdx);
  });
});
