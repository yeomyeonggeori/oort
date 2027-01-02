// 모듈에 남는 메모리의 분류표와 지킴이 (#4289, ADR-0227 D5). 저장소의 분류표(웹 `storageAccess.test.ts`)와 같은 생각이다.
//
// 새 줄이 빨개지면: 그 값이 한 계정의 것인지부터 정한다. 계정의 것이면 화면이 내려갈 때 비우거나(TREE), `session/accountMemory.ts` 에서 칸이 바뀔 때
// 비우거나(MOVE), 열쇠에 계정을 넣는다(KEYED). 같은 서버의 워크스페이스에는 한 사람만 들어오므로(ADR-0227 D1 · I-15) 워크스페이스 · 대화 · 글의 id 가 열쇠면 계정이
// 갈린다. 계정과 상관없으면 PHONE 이다.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

import {memoryOf, moduleMemory} from './testkit/moduleMemory';

/** 칸이 바뀌는 그 자리에서 `forgetScreenMemory` 가 부르는 함수. */
const MOVE: Rows = [
  ['lib/entryDrafts.ts', 'held', 'clearEntryDrafts'],
  ['features/conversation/sendLine.ts', 'runner held socketUp', 'stopSendLine'],
  ['features/onboarding/phoneFlow.ts', 'connectedRoute keyEnrollmentArmed notifyPrimerHeld phoneFinishArmed', 'resetConnectRoute'],
];

/** 앞 화면이 내려가며 비운다: `비우는 것 ← 부르는 파일`. 사람이 나갈 때만 도는 자리에 있으면 안 된다: 옮기는 사람은 나가지 않는다. */
const TREE: Rows = [
  ['core:features/agents/ourRuns.ts', 'agents asked', 'resetOurRuns ← features/agents/agentRunProgressStore.ts'],
  ['core:features/attachments/channelMedia.ts', 'foldedAbsentWorkspaces', 'subscribeAttachmentContentForgotten ← features/attachments/channelMediaSurface.ts'],
  ['core:features/readState/viewingBeat.ts', 'entries', 'holdChannelViewing ← features/readState/useViewingBeat.ts'],
  ['core:lib/api.ts', 'ledgerDoorbellRejected ledgerToolsRejected ledgerActivityRejected', 'resetRunLedgerIncludeProbe ← features/agents/agentRunProgressStore.ts'],
  ['design/theme.tsx', 'mobileWorkspaceDefault', 'setMobileWorkspaceDefaultAppearance ← shell/AppShell.tsx'],
  ['features/agents/agentRunProgressStore.ts', 'byChannel unsupported recalls nudgeChannel noteFrame', 'resetRunProgress ← features/agents/AgentWorkingRail.tsx'],
  ['features/agents/comettoFloor.ts', 'all', 'settle ← features/agents/comettoFloor.ts'],
  ['features/agents/endedRuns.ts', 'ended results', 'resetEndedRuns ← features/agents/AgentWorkingRail.tsx'],
  ['features/agents/workingSignal.ts', 'signals', 'resetAgentWorking ← features/agents/AgentWorkingRail.tsx'],
  ['features/aiConsent/consentLine.ts', 'returned waiting', 'stopSendLine ← session/useSession.tsx'],
  ['features/attachments/ThemeFileCard.tsx', 'loaded generation', 'subscribeAttachmentContentForgotten ← features/attachments/ThemeFileCard.tsx'],
  ['features/attachments/content.ts', 'cached inflight contentGeneration channelGenerations', 'forgetAttachmentContent ← session/useSession.tsx'],
  ['features/attachments/fileCardStore.ts', 'entries receiptTimers inFlightActions storeGeneration', 'subscribeAttachmentContentForgotten ← features/attachments/fileCardStore.ts'],
  ['features/conversation/memberAvatarImage.ts', 'index inflight failedUntil adopted generation', 'clearMemberAvatarCache ← session/useSession.tsx'],
  ['features/conversation/typingSignals.ts', 'signals', 'resetTyping ← screens/ConversationScreen.tsx'],
  ['features/webhooks/queries.ts', 'lastPurgeSeq guardByScope', 'purgeExternalWebhooksQueries ← session/useSession.tsx'],
  ['features/workspace/queries.ts', 'lastRosterResetSeq rosterServerByWorkspace workspaceAuthByWorkspace', 'resetRosterServerState ← features/webhooks/queries.ts'],
  ['liveActivity/linkInbox.ts', 'pending', 'dropPendingLiveActivityTapOnSignedOut ← session/useSession.tsx'],
  ['push/viewedConversation.ts', 'published', 'useReportViewedConversation ← screens/ConversationScreen.tsx'],
  ['storage/measureMemory.ts', 'attachmentSizeMemory unfurlHeightMemory', 'forgetMeasuredSizes ← session/useSession.tsx'],
];

/** 열쇠가 계정을 가른다: 무엇이 열쇠인가. */
const KEYED: Rows = [
  ['core:features/auth/signedControl.ts', 'unconfirmedInputs', '워크스페이스 · 세션 · 글'],
  ['core:features/channels/dmLeave.ts', 'foldedAbsent', '워크스페이스'],
  ['core:features/moderation/wordFilter.ts', 'writers', '로그인의 세대 · 서버 · 멤버 · 워크스페이스. 저장이 도는 동안만 든다'],
  ['core:lib/api.ts', 'rotations bindPending', '계정의 칸 그 자체'],
  ['features/attachments/content.ts', 'measuredSizes', '첨부. 가로세로의 숫자뿐이다'],
  ['features/attachments/draftStore.ts', 'surfaces files inflight pumping sessionGeneration', '워크스페이스 · 대화. 화면이 내려가면 올리던 것을 멈추고, 그 계정의 로그인이 끝나면 비운다'],
  ['features/attachments/videoContent.ts', 'posters posterRequests', '받은 파일의 세대 · 워크스페이스 · 대화 · 첨부'],
  ['features/conversation/ComettoWorkingRow.tsx', 'lastRuns', '대화'],
  ['features/conversation/failedSends.ts', 'closedForSignOut openFor leftChannelFloors', '워크스페이스 · 대화. 누구에게 열려 있는지는 세션이 설 때마다 다시 정한다'],
  ['features/conversation/reactionChipMotion.ts', 'notes lastSeq slots playTokens', '글 · 이모지. 나머지는 1초 안의 셈이다'],
  ['features/conversation/sendArrival.ts', 'arrived inFlight releaseTimers snapshot', '보낸 글의 번호'],
  ['features/conversation/unfurlImage.ts', 'previews inflight failures', '워크스페이스가 든 주소'],
  ['features/conversation/useMentionRenotify.ts', 'store', '서버 · 워크스페이스 · 멤버. 다른 열쇠가 서면 앞 것을 스스로 버린다'],
  ['features/deviceKey/useDeviceKey.ts', 'autoReconnectTried placeHeld', '등록한 키의 줄 · 워크스페이스'],
  ['features/expressions/suggestMemory.ts', 'memories', '멤버 · 대화'],
  ['features/expressions/useExpressionSuggestSetting.ts', 'unsaved parsedFrom parsedMap', '워크스페이스 · 멤버'],
  ['features/onboarding/phoneOnboardingMarks.ts', 'memory', '저장소의 열쇠. 값이 멤버의 목록이다'],
  ['features/quickAsk/askBook.ts', 'kept standing', '워크스페이스 · 멤버. 선 책은 화면이 내려가면 놓고, 맡아 둔 말은 그 계정이 나가면 지운다'],
  ['features/search/searchRecents.ts', 'cache adopted', '워크스페이스 · 멤버'],
  ['features/work/delegate/session.ts', 'drafts', '워크스페이스'],
  ['push/presentation.ts', 'exportedAvatars exportedChannels', '알림 계정 하나의 것만 든다. 그 계정의 로그인이 끝나면 비운다'],
  ['push/queuedReplies.ts', 'running again', '돌고 있는 일. 답장마다 남긴 사람이 적혀 있고, 지금 사람의 일인지 보내기 전에 다시 본다'],
];

/** 계정 묶음 자체. */
const ACCOUNTS: Rows = [
  ['core:lib/sessionStamp.ts', 'epoch', '세션 번호: 칸이 바뀔 때마다 오른다'],
  ['core:runtime/host.ts', 'current', '코어가 부르는 이 앱'],
  ['features/expressions/disk/generation.ts', 'generation', '그림 캐시의 세대'],
  ['push/pushOwner.ts', 'leaving stuck', '나가는 중인 앞 알림 계정. 다음 사람의 등록이 되면 비운다'],
  ['push/pushFetchSession.ts', 'parked clears', '알림 확장에 놓은 토큰의 사본. 놓은 것을 지울 때 함께 비운다'],
  ['session/accountMove.ts', 'stage roots cleared working', '옮겨 가는 일'],
  ['session/accounts.ts', 'cached', '화면에 준 목록'],
  ['storage/accountLedger.ts', 'ledger faces bell loaded foreign unread unsure covered', '장부'],
  ['storage/secureSession.ts', 'sharedSweepPending stores currentSlot sweeping initPromise', '칸'],
  ['storage/serverBase.ts', 'chosen loaded endSessions', '서버 주소'],
];

/** 이 폰의 것: 취향 · 손버릇 · 기기가 할 수 있는 것 · 풀어 둔 표 · 시험 이음새. */
const PHONE: Rows = [
  ['boot/launch.ts', 'now turns seat holders', '켜는 그림'],
  ['boot/polyfills.ts', 'HEX', '표'],
  ['core:design/bubble.ts', 'mineTokenIndexCache otherTokenIndexCache customSignalSoftCache', '색'],
  ['core:design/deriveCatalog.ts', 'modeCache presetCache', '색'],
  ['core:design/fontName.ts', 'fontNameRe', '표'],
  ['core:features/channels/model.ts', 'categoryPatterns', '표'],
  ['core:features/channels/nameCollation.ts', 'current', '언어'],
  ['core:features/expressions/suggestMeaning.ts', 'built', '표'],
  ['core:features/notifications/entryDismiss.ts', 'shared', '듣는 이의 목록'],
  ['core:features/readState/viewingBeat.ts', 'legacyServers', '서버가 할 수 있는 것'],
  ['core:features/scheduled/presets.ts', 'intlFormatters', '언어'],
  ['core:features/settings/inviteCard.ts', 'made', '표'],
  ['core:features/timeline/editedLabel.ts', 'dayFormatters', '언어'],
  ['core:features/timeline/mentionRenotify.ts', 'dayFormatters', '언어'],
  ['core:features/timeline/serverClock.ts', 'offsetMs', '서버의 시계: 모든 계정이 같은 서버다'],
  ['core:features/timeline/unfurlDraft.ts', 'SCHEME', '표'],
  ['core:lib/calendar.ts', 'localeMeridiemCache', '언어'],
  ['core:lib/qr.ts', 'EXP LOG', '표'],
  ['deeplink/joinLink.ts', 'pending launchRead nextToken holders stop', '이 폰에 온 초대 링크. 아직 누구의 것도 아니다'],
  ['deeplink/openLink.ts', 'pending launchRead nextToken', '이 폰에 온 「앱에서 열기」 링크(id 둘). 로그인한 셸이 바로 가져간다'],
  ['design/appearanceState.ts', 'palettes states', '색'],
  ['design/background/photoNative.ts', 'cachedDirectory', '자리'],
  ['design/background/store.ts', 'disk current', '배경: 이 폰의 사람의 것이고 마지막 로그인이 끝날 때 지운다'],
  ['design/glass.tsx', 'blurAnswer liquidAnswer', '기기가 할 수 있는 것'],
  ['features/appRuns/appRuns.ts', 'round on', '앱이 꺼진 횟수: 서버마다 하나다'],
  ['features/appUpdate/feed.ts', 'cache inFlight', '새 판'],
  ['features/attachments/fileCardStore.ts', 'sharedOnline stopNetInfo overrideSavePorts', '기기의 연결 · 시험 이음새'],
  ['features/attachments/filePreview.ts', 'previewCopySeq overridePorts', '셈 · 시험 이음새'],
  ['features/attachments/pasteInput.tsx', 'cachedFactory cachedNativeView', '기기가 할 수 있는 것'],
  ['features/connection/deviceOnline.ts', 'known', '기기의 연결'],
  ['features/conversation/MessageRow.tsx', 'rowRenders', '시험의 셈'],
  ['features/conversation/Timeline.tsx', 'renderItemCalls', '시험의 셈'],
  ['features/conversation/appsTail.ts', 'NO_PROVIDER_CLIENT', '공급자 없이 그릴 때만 쓰는 빈 캐시'],
  ['features/conversation/holdDim.tsx', 'dim', '누르는 동안의 어둠'],
  ['features/conversation/memberAvatarImage.ts', 'cachedDirectory', '자리'],
  ['features/conversation/replyCopy.ts', 'isolatedMessages', '언어'],
  ['features/conversation/unfurlImage.ts', 'load', '시험 이음새'],
  ['features/emoji/catalog.ts', 'parsed', '표'],
  ['features/emoji/catalogMemory.ts', 'remembered', '표'],
  ['features/emoji/preferences.ts', 'emojiFrequency emojiSkinTone', '손버릇'],
  ['features/expressions/ExpressionKeyboardPanel.tsx', 'lastTab', '손버릇: 마지막에 본 탭의 이름'],
  ['features/expressions/disk/fileBackend.ts', 'shared', '자리'],
  ['features/hostedAgents/queries.ts', 'noProviderClient', '공급자 없이 그릴 때만 쓰는 빈 캐시'],
  ['features/inbox/useMailbox.ts', 'nextMailboxMountId', '셈'],
  ['features/profile/avatarPhotoNative.ts', 'pickedGeneration', '셈: 고르기 시작한 때의 얼굴 캐시 세대'],
  ['features/releaseNotes/seenStore.ts', 'cache', '본 소식의 판 번호'],
  ['features/work/ask/spawnPort.ts', 'current', '기기가 할 수 있는 것'],
  ['features/work/workStreamTiming.ts', 'ring logged', '재는 값: 숫자와 세션 번호뿐이다'],
  ['features/workspace/queries.ts', 'workspaceAuthSeq channelsFetchVersion', '셈: 늘기만 한다'],
  ['i18n/preferencePort.ts', 'preferences', '언어'],
  ['i18n/useFormatMessage.ts', 'fallback', '언어'],
  ['i18n/useLocaleService.ts', 'fallback', '언어'],
  ['i18n/useMobileMessages.ts', 'isolatedMessages', '언어'],
  ['lib/haptics.ts', 'appEpoch cached lastAt', '기기의 떨림'],
  ['lib/keyboardMemory.ts', 'remembered started', '키보드의 높이'],
  ['lib/shareSheet.ts', 'held', '떠 있는 공유 시트의 수'],
  ['lib/useDictation.ts', 'lastId', '셈'],
  ['lib/useReduceMotion.ts', 'known holders epoch stopListening', '접근성 설정'],
  ['liveActivity/controller.ts', 'defaultAdapterFactory', '시험 이음새'],
  ['liveActivity/linkInbox.ts', 'installed nextToken urlSubscription', '듣기'],
  ['liveActivity/native.ts', 'nativeModuleOverride', '시험 이음새'],
  ['push/appBadge.ts', 'lastWrite', '적기의 차례'],
  ['push/categories.ts', 'categoryRegistration', '적기의 차례'],
  ['push/permissionStatus.ts', 'permissionReader', '시험 이음새'],
  ['push/pushOwner.ts', 'blocked', 'iOS 가 이 폰의 알림을 막았는가'],
  ['realtime/diagnostics.ts', 'entries', '연결 기록: 정해진 낱말과 숫자뿐이다'],
  ['storage/kv.ts', 'instance', '저장소'],
];

type Rows = ReadonlyArray<readonly [file: string, names: string, how: string]>;

const SRC = join(__dirname, '../src');
const source = (path: string) => readFileSync(join(SRC, path), 'utf8');

it('표는 코드에 있는 것과 꼭 같다', () => {
  const listed: Record<string, string[]> = {};
  for (const [file, names] of [...MOVE, ...TREE, ...KEYED, ...ACCOUNTS, ...PHONE]) (listed[file] ??= []).push(...names.split(' '));
  const sorted = (table: Record<string, string[]>) => Object.fromEntries(Object.keys(table).sort().map(file => [file, [...table[file]!].sort()]));
  expect(sorted(listed)).toEqual(sorted(moduleMemory()));
});

it('칸이 바뀔 때 비우는 것은 정말 거기서 불린다', () => {
  const [, body] = /export function forgetScreenMemory\(\): void \{([^}]*)\}/.exec(source('session/accountMemory.ts'))!;
  expect(body!.match(/\w+(?=\(\);)/g)?.sort()).toEqual(MOVE.map(([, , call]) => call).sort());
});

it('앞 화면이 내려가며 비우는 것은 그 파일에서 정말 불린다. 로그인 화면이 설 때나 로그아웃할 때만 부르는 것은 치지 않는다', () => {
  const [provider] = /export function SessionProvider\([\s\S]*?\n {2}const leave = useCallback\(/.exec(source('session/useSession.tsx'))!;
  const missing = TREE.filter(([, , how]) => {
    const [call, caller] = how.split(' ← ') as [string, string];
    const code = caller === 'session/useSession.tsx' ? provider : source(caller);
    return !new RegExp(`(?<!function )\\b${call}\\(`).test(code);
  });
  expect(missing).toEqual([]);
});

it('찾는 눈이 보는 것과 보지 않는 것', () => {
  expect(
    memoryOf(`
      let count = 0; export const bump = () => { count += 1; };
      let never: string;
      const seen = new Map<string, number>(); seen.set('a', 1);
      const fixed = new Set(['a']);
      const listeners = new Set<() => void>(); listeners.add(() => {});
      const byClient = new WeakMap<object, string>(); byClient.set({}, '');
      const last: {at: number} = {at: 0}; function mark() { last.at = 1; }
      const rows: string[] = []; rows.push('a');
      const book = new Notebook(); const prefs = createPrefsStore();
      const Row = memo(() => null); Row.displayName = 'Row';
      function local() { const inside = new Map(); inside.set(1, 1); }
    `),
  ).toEqual(['count', 'seen', 'last', 'rows', 'book', 'prefs']);
});
