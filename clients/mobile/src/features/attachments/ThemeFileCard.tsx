import { THEME_FILE_MAX_BYTES } from '@momo/core/design/themeFile';
import { planPhoneThemeFile, themeFileOverrideCount } from '@momo/core/design/themeFile';
import { judgeThemeFileText, type ThemeFileVerdict } from '@momo/core/design/themeFileVerdict';
import { catalogEntry } from '@momo/core/design/deriveCatalog';
import { THEME_LABELS, isThemeId, type Mode } from '@momo/core/design/themes';
import { baseModes, deriveUserThemeMode } from '@momo/core/design/userThemeDerive';
import type { UserThemeBase } from '@momo/core/design/userTheme';
import type { MessageAttachment } from '@momo/core/features/attachments/model';
import React, { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { font, line, radius, space, type Palette } from '../../design/tokens';
import { useStyles, useTheme } from '../../design/theme';
import { useFormatMessage } from '../../i18n/useFormatMessage';
import { CONV } from '../conversation/convDesign';
import { isCurrentSession, sessionStamp } from '@momo/core/lib/sessionStamp';
import { downloadAttachmentFile, subscribeAttachmentContentForgotten } from './content';

// =============================================================================
// 폰 대화의 세팅 카드 — 보기만 (#6244, ADR-0186 C10-22 2 · C10-21 셋째 줄 · C10-26 「공유 창 · 세팅 카드」 칸).
//
// 웹 `ThemeFileCard`와 같은 조건 · 같은 판정이다: 후보는 `themeFileCardIds`(쓴 이가 사람 · 이름 · 메타데이터 8,192바이트 · 처음 넷),
// 받은 파일의 실제 크기를 글로 읽기 전에 다시 보고, `judgeThemeFileText`를 지나야 카드다. 지면 지금의 파일 카드(`fallback`)다.
// 머리는 메시지 쓴 이 「○○ 님의 세팅」(파일 속 이름 · 만든 이가 아니다), 견본은 판정을 지난 모양의 파생 색만 칠한 작은 대화(사진 0).
//
// **폰 카드는 보기까지다.** 폰이 입는 길(가져오기 화면 · 입어 보기 · 적용)은 #6260이 붙인다. 그래서 단추가 없고, 고친 색이 든 세팅은
// 문서의 한 줄(「색을 고친 테마는 맥·웹에서 적용할 수 있어요.」)을 보인다. 카드는 누르는 부품이 아니라서 길게 누르기는 메시지 행이 받는다.
// 받는 동안은 카드와 같은 높이의 틀이 선다(머리 한 줄 · 견본 64 · 안내 한 줄은 늘 같은 높이).
// =============================================================================

const SWATCH_W = 96;
const SWATCH_H = 64;

type Loaded = { kind: 'loading' } | { kind: 'card'; verdict: Extract<ThemeFileVerdict, { ok: true }> } | { kind: 'file' };

/** 받는 쪽 값이 없는 판정: 폰 카드는 보기만이라 받는 기기의 강조색 · 배경을 계획에 쓰지 않는다. */
const NO_RECEIVER = { signal: null, wallpaper: undefined, overrides: undefined } as const;

// 판정 기억은 **계정 · 로그인 세대마다**다(#6244): 열쇠 머리에 지금 세션의 멤버를 넣고, 세션 경계에서 받은 파일과 함께 비운다
// (`forgetAttachmentContent`). 경계 전에 떠난 읽기의 답은 기억하지도 그리지도 않는다.
const loaded = new Map<string, Loaded>();
let generation = 0;
subscribeAttachmentContentForgotten(() => {
  generation += 1;
  loaded.clear();
});

function memoryKey(workspaceId: string, attachmentId: string): string {
  return `${sessionStamp().member ?? '-'}|${workspaceId}|${attachmentId}`.toLowerCase();
}

/** 받은 결과. `null`: 받지 못함(이번만 파일 카드) · `'stale'`: 시작한 세션이 끝남(버림). */
async function load(workspaceId: string, channelId: string, attachment: MessageAttachment): Promise<Loaded | null | 'stale'> {
  const startedAs = sessionStamp();
  const startedIn = generation;
  const result = await read(workspaceId, channelId, attachment);
  return startedIn === generation && isCurrentSession(startedAs) ? result : 'stale';
}

async function read(workspaceId: string, channelId: string, attachment: MessageAttachment): Promise<Loaded | null> {
  try {
    const file = await downloadAttachmentFile(workspaceId, channelId, attachment);
    // 메타데이터가 거짓이어도 실제 크기로 한 번 더 막는다: 상한을 넘으면 글로 읽지 않는다.
    if (file.size > THEME_FILE_MAX_BYTES) return { kind: 'file' };
    const verdict = judgeThemeFileText(await file.text(), NO_RECEIVER, { keepFontSize: true });
    return verdict.ok ? { kind: 'card', verdict } : { kind: 'file' };
  } catch {
    // 받지 못함: 이번 그리기만 파일 카드, 기억하지 않는다.
    return null;
  }
}

function baseLabel(base: UserThemeBase): string {
  if (isThemeId(base)) return THEME_LABELS[base];
  return catalogEntry(base.slice('catalog:'.length))?.label ?? base;
}

function Swatch({ verdict, scheme }: { verdict: Extract<ThemeFileVerdict, { ok: true }>; scheme: Mode }): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const theme = verdict.plan.theme;
  const modes = useMemo(() => baseModes(theme.base), [theme.base]);
  const mode = modes.includes(scheme) ? scheme : modes[0];
  const tokens = useMemo(() => (mode === undefined ? null : (deriveUserThemeMode(theme, mode).derived?.tokens ?? null)), [theme, mode]);
  if (tokens === null || mode === undefined) return null;
  // 띠는 판정이 낸 파생 색이다(띠만 든 파일은 저장할 테마에 띠가 없어 `plan.theme`만으로는 빠진다).
  const band = verdict.bands[mode];
  // 엔진이 낸 #RRGGBB만 칠한다: 바닥 · 사이드바 띠 · 남의 말풍선(면) · 내 말풍선(신호) · 주 단추(잉크).
  return (
    <View style={[styles.swatch, { backgroundColor: tokens.canvas[1] }]} testID="theme-file-card-swatch" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <View style={[styles.band, { backgroundColor: band ?? tokens.canvas[1] }]} />
      <View style={styles.talk}>
        <View style={[styles.bubbleOther, { backgroundColor: tokens.color.surface }]} />
        <View style={[styles.bubbleMine, { backgroundColor: tokens.color.signal }]} />
        <View style={[styles.button, { backgroundColor: tokens.color.ink }]} />
      </View>
    </View>
  );
}

export function ThemeFileCard({
  workspaceId,
  channelId,
  attachment,
  authorName,
  mine,
  fallback,
}: {
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  /** 메시지를 쓴 사람의 표시 이름(서버가 아는 사실). */
  authorName: string;
  /** 보는 사람이 쓴 메시지: 「내가 건넨 세팅」. */
  mine: boolean;
  /** 판정에 지거나 받지 못하면 그리는 지금의 파일 카드. */
  fallback: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const { scheme } = useTheme();
  const formatMessage = useFormatMessage();
  const key = memoryKey(workspaceId, attachment.id);
  const [state, setState] = useState<Loaded>(() => loaded.get(key) ?? { kind: 'loading' });
  useEffect(() => {
    const hit = loaded.get(key);
    if (hit !== undefined) {
      setState(hit);
      return;
    }
    let live = true;
    void load(workspaceId, channelId, attachment).then(result => {
      if (result === 'stale') return;
      if (result !== null) loaded.set(key, result);
      if (live) setState(result ?? { kind: 'file' });
    });
    return () => {
      live = false;
    };
  }, [key, workspaceId, channelId, attachment]);

  if (state.kind === 'file') return <>{fallback}</>;
  if (state.kind === 'loading') {
    return (
      <View style={styles.card} testID="theme-file-card-frame" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <View style={styles.headRow} />
        <View style={styles.body}>
          <View style={[styles.swatch, styles.swatchPending]} />
        </View>
        <View style={styles.hintRow} />
      </View>
    );
  }
  const { verdict } = state;
  const heading = mine ? formatMessage('attachments.themeCard.mine') : formatMessage('attachments.themeCard.from', { name: authorName });
  const overrides = themeFileOverrideCount(verdict.look.overrides);
  const base = baseLabel(verdict.look.base);
  const summary = overrides > 0 ? formatMessage('attachments.themeCard.summaryEdited', { base, count: overrides }) : formatMessage('attachments.themeCard.summary', { base });
  const viewOnly = planPhoneThemeFile(verdict.look).kind === 'view-only';
  const kb = Math.max(0.1, Math.round(verdict.bytes / 102.4) / 10);
  return (
    <View
      style={styles.card}
      testID="theme-file-card"
      accessible
      accessibilityLabel={[heading, verdict.look.name, summary, viewOnly ? formatMessage('attachments.themeCard.phoneViewOnly') : ''].filter(Boolean).join(', ')}
    >
      <View style={styles.headRow}>
        <Text style={styles.head} numberOfLines={1} testID="theme-file-card-heading">
          {heading}
        </Text>
        <Text style={styles.size}>{formatMessage('attachments.themeCard.size', { kb })}</Text>
      </View>
      <View style={styles.body}>
        <Swatch verdict={verdict} scheme={scheme} />
        <View style={styles.names}>
          <Text style={styles.name} numberOfLines={1} testID="theme-file-card-name">
            {verdict.look.name}
          </Text>
          <Text style={styles.summary} numberOfLines={1}>
            {summary}
          </Text>
        </View>
      </View>
      <View style={styles.hintRow}>
        {viewOnly ? (
          <Text style={styles.hint} numberOfLines={1} testID="theme-file-card-view-only">
            {formatMessage('attachments.themeCard.phoneViewOnly')}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {
      width: '100%',
      maxWidth: CONV.fileMaxWidth,
      gap: space.sm,
      paddingVertical: space.sm,
      paddingHorizontal: space.md,
      borderRadius: radius.row,
      borderWidth: 1,
      borderColor: color.border,
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
    },
    headRow: { height: line.meta, flexDirection: 'row', alignItems: 'center', gap: space.sm },
    head: { flex: 1, minWidth: 0, fontSize: font.meta, lineHeight: line.meta, fontWeight: '600', color: color.textMuted },
    size: { fontSize: font.meta, lineHeight: line.meta, color: color.textMuted, fontVariant: ['tabular-nums'] },
    body: { height: SWATCH_H, flexDirection: 'row', alignItems: 'center', gap: space.md },
    swatch: { width: SWATCH_W, height: SWATCH_H, flexDirection: 'row', overflow: 'hidden', borderRadius: radius.badge, borderWidth: 1, borderColor: color.border },
    swatchPending: { backgroundColor: color.surfaceMuted },
    band: { width: SWATCH_W / 4 },
    talk: { flex: 1, justifyContent: 'center', gap: space.xs, padding: space.sm },
    bubbleOther: { height: space.sm, width: '60%', borderRadius: radius.badge },
    bubbleMine: { height: space.sm, width: '50%', alignSelf: 'flex-end', borderRadius: radius.badge },
    button: { height: space.sm, width: '33%', alignSelf: 'flex-end', marginTop: space.xs, borderRadius: radius.badge },
    names: { flex: 1, minWidth: 0 },
    name: { fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text },
    summary: { fontSize: font.meta, lineHeight: line.meta, color: color.textMuted },
    hintRow: { height: line.meta, justifyContent: 'center' },
    hint: { fontSize: font.meta, lineHeight: line.meta, color: color.textMuted },
  });

/** 시험 전용: 모듈 기억을 비운다. */
export function resetThemeFileCardsForTest(): void {
  loaded.clear();
}
