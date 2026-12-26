import type {Message} from '@momo/core/lib/api';
import {makeStressRoster} from '@momo/core/features/timeline/stress';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import * as Clipboard from 'expo-clipboard';
import {File, Paths} from 'expo-file-system';
import React, {useCallback, useEffect, useState} from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';

import {Screen} from '../src/design/atoms';
import {useStyles} from '../src/design/theme';
import {font, line, radius, space, TOUCH_TARGET, type Palette} from '../src/design/tokens';
import {
  addPickedFiles,
  attachmentSurfaceKey,
  clearSurface,
  useAttachmentSurface,
} from '../src/features/attachments/draftStore';
import {isPasteInputNativeAvailable} from '../src/features/attachments/pasteInput';
import {Composer} from '../src/features/conversation/Composer';
import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {ConversationLayout} from '../src/features/conversation/ConversationLayout';
import {Timeline} from '../src/features/conversation/Timeline';

// =============================================================================
// 입력창 그림 바로 붙여넣기 개발 전용 표면 (#6589, 시안 9 V1).
//
// `measure/` 아래 파일은 `metro.config.js` 가 출시 번들(`dev: false`)에서 차단한다.
//
//   xcrun devicectl / simctl launch ... --args -momoMeasure PASTE-INPUT
//   (라이트: LIGHT-PASTE-INPUT)
//
//   '' | 'idle'   실제 대화 화면(캡처용, 디버그 막대 없음 — 붙이기 전·후 밝게/어둡게)
//   'offline'     오프라인 대화(그림 붙여넣기 → 0개 + 「오프라인이라 올리지 못했어요」)
//   'full18'      18개 미리 채운 대화(5장 붙여넣기 → 20개 + 3개 초과 줄)
//   'gate'        실기기 1단계 관문 + 대조(Acceptance A1 · A2) 시험 화면:
//                 1) 다른 앱(사진·Safari)에서 그림만 복사 → 입력창 길게 눌러 「붙여넣기」 표시 여부
//                 2) 「붙여넣기」 누름 → 시스템 허용 알림 0회 · 첨부 칸 썸네일 확인
//                 3) 같은 그림으로 상단 「대조: 앱이 스스로 읽기」 누름 → 시스템 허용 알림 1회 대조
// =============================================================================

const WS = '00000000-0000-7000-8000-0000000000e8';
const CHANNEL = 'paste-input-measure';
const TARGET = {workspaceId: WS, channelId: CHANNEL};
const SURFACE_KEY = attachmentSurfaceKey(TARGET);

const ROSTER = makeStressRoster();
const DIRECTORY = makeDirectory(ROSTER);
const SELF = (ROSTER.find(m => m.kind === 'human') ?? ROSTER[0]).id;
const PEER =
  (ROSTER.find(m => m.kind === 'agent') ??
    ROSTER.find(m => m.id !== SELF) ??
    ROSTER[0]).id;
const PEER_NAME =
  ROSTER.find(m => m.id === PEER)?.displayName ?? '대화';

const NOW = 1_700_000_000_000;
const NO_TOP = {paddingTop: 0} as const;

function message(seq: number, author: string, body: string): Message {
  return {
    id: `00000000-0000-7000-8000-00000000e${String(seq).padStart(3, '0')}`,
    channelId: CHANNEL,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: author,
    type: 'text',
    body,
    state: 'sent',
    createdAtMs: NOW - (8 - seq) * 60_000,
  } as Message;
}

const MESSAGES: Message[] = [
  message(1, PEER, '시안 캡처 파일 올리면 바로 확인해 볼게요.'),
  message(2, SELF, '지금 사진 앱에서 복사해서 붙여 넣어 볼게요.'),
  message(3, PEER, '좋아요. 움직이는 그림도 그대로 올라가는지 같이 봐요.'),
];

/** 1×1 PNG 바이트 — 18개 채움 씨앗용 임시 파일. */
const SEED_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60, 0x60, 0xf8, 0xcf,
  0x00, 0x00, 0x02, 0x05, 0x01, 0x02, 0xa2, 0x87, 0x5d, 0x78, 0x00, 0x00,
  0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function seedDrafts(count: number): void {
  clearSurface(SURFACE_KEY);
  const picked = Array.from({length: count}, (_, idx) => {
    const name = `seed-${String(idx + 1).padStart(2, '0')}.png`;
    const file = new File(
      Paths.cache,
      `oort-pasted-measure-${Date.now()}-${idx}-${name}`,
    );
    try {
      file.write(SEED_PNG_BYTES);
    } catch {
      // ignore in environments without writable cache
    }
    return {
      uri: file.uri,
      name,
      mime: 'image/png',
      sizeBytes: SEED_PNG_BYTES.length,
      sizeKnown: true,
      temporary: true,
    };
  });
  addPickedFiles(SURFACE_KEY, TARGET, picked);
}

export function PasteInputSurface({which}: {which: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const isGate = which === 'gate';
  const [offline, setOffline] = useState(which === 'offline');
  const [contrastResult, setContrastResult] = useState<string>('대기');
  const surface = useAttachmentSurface(SURFACE_KEY);
  const nativeReady = isPasteInputNativeAvailable();

  useEffect(() => {
    setOffline(which === 'offline');
    if (which === 'full18') {
      seedDrafts(18);
    } else {
      clearSurface(SURFACE_KEY);
    }
    return () => {
      clearSurface(SURFACE_KEY);
    };
  }, [which]);

  // 개발 전용 대조(Acceptance A2): 앱이 스스로 클립보드를 읽으면 시스템 허용 알림이 뜸을
  // 같은 기기·같은 그림에서 확인한다. 제품 코드(`src/`)에는 이 호출이 없다.
  const runContrastRead = useCallback(async () => {
    setContrastResult('읽는 중…');
    try {
      const reader = (
        Clipboard as unknown as {
          getImageAsync?: (opts: {
            format: 'png';
          }) => Promise<{data?: string; size?: {width: number; height: number}} | null>;
        }
      ).getImageAsync;
      if (typeof reader !== 'function') {
        setContrastResult('getImageAsync 없음');
        return;
      }
      const image = await reader({format: 'png'});
      if (image === null) {
        setContrastResult('응답: 그림 없음(또는 거부)');
      } else {
        setContrastResult(
          `응답: 그림 읽음 (${image.size?.width ?? '?'}×${image.size?.height ?? '?'})`,
        );
      }
    } catch (error) {
      setContrastResult(
        `오류: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }, []);

  const latest = surface.drafts[surface.drafts.length - 1];

  return (
    <Screen style={NO_TOP}>
      <ConversationHeader
        title={PEER_NAME}
        kind="dm"
        peerId={PEER}
        peerStatusTone="ok"
        directory={DIRECTORY}
        onBack={() => {}}
        onOpenMenu={() => {}}
        onOpenInfo={() => {}}
        railStatus={offline ? 'disconnected' : 'connected'}
      />
      {isGate ? (
        <View style={styles.gateBar} testID="paste-gate-panel">
          <Text style={styles.gateTitle} testID="paste-gate-status">
            {`#6589 관문 · 모듈=${nativeReady ? '연결됨' : '없음'} · 첨부=${surface.drafts.length} · 거절=${surface.rejected}`}
          </Text>
          <Text style={styles.gateDetail} numberOfLines={2}>
            {latest === undefined
              ? `최근: 없음 · 대조=${contrastResult}`
              : `최근: ${latest.name} (${latest.mime}, ${latest.sizeBytes}B) · 대조=${contrastResult}`}
          </Text>
          <View style={styles.gateActions}>
            <Pressable
              accessibilityRole="button"
              onPress={() => void runContrastRead()}
              style={styles.gateBtn}
              testID="paste-gate-contrast">
              <Text style={styles.gateBtnText}>대조: 스스로 읽기</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setOffline(prev => !prev)}
              style={styles.gateBtn}
              testID="paste-gate-offline">
              <Text style={styles.gateBtnText}>
                {offline ? '온라인으로' : '오프라인으로'}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => seedDrafts(18)}
              style={styles.gateBtn}
              testID="paste-gate-seed18">
              <Text style={styles.gateBtnText}>18개 채우기</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => clearSurface(SURFACE_KEY)}
              style={styles.gateBtn}
              testID="paste-gate-clear">
              <Text style={styles.gateBtnText}>비우기</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      <ConversationLayout
        list={
          <Timeline
            messages={MESSAGES}
            directory={DIRECTORY}
            status="ready"
            channelKind="dm"
            myMemberId={SELF}
            nowMs={NOW}
          />
        }
        composer={
          <Composer
            recipient="person"
            channelLabel={PEER_NAME}
            directory={DIRECTORY}
            draftKey={`measure:paste-input:${which}`}
            attachmentTarget={TARGET}
            offline={offline}
            onSend={() => {}}
          />
        }
      />
    </Screen>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    gateBar: {
      marginHorizontal: space.md,
      marginTop: space.xs,
      marginBottom: space.xs,
      padding: space.sm,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: color.border,
      backgroundColor: color.surface,
      gap: space.xs,
    },
    gateTitle: {
      fontSize: font.meta,
      lineHeight: line.meta,
      fontWeight: '700',
      color: color.text,
    },
    gateDetail: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    gateActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: space.xs,
    },
    gateBtn: {
      minHeight: TOUCH_TARGET,
      paddingHorizontal: space.sm,
      justifyContent: 'center',
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: color.border,
      backgroundColor: color.surfaceMuted,
    },
    gateBtnText: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.text,
    },
  });
