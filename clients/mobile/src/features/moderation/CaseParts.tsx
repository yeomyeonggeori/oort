import {formatBytes, showsInlinePreview} from '@momo/core/features/attachments/model';
import {roleLabel} from '@momo/core/features/directory/model';
import {caseMark, caseReasonKey, isLate, reportedBy, type CaseCopy, type CaseFile, type DeskCase} from '@momo/core/features/moderation/desk';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import React, {useMemo, useState} from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';

import {OutlineButton, QuietButton, Sentence} from '../../design/atoms';
import {MODERATION_ICONS, MODERATION_ICON_SIZE} from '../../design/icons/moderationIcons';
import {useBubbleChoice, usePalette, useStyles} from '../../design/theme';
import {font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useNow} from '../../lib/useNow';
import {useSession} from '../../session/useSession';
import {Avatar} from '../conversation/Avatar';
import {bubbleFor} from '../conversation/bubble';
import {StatusChip} from '../hostedAgents/StatusChip';
import {useRoleLabels} from '../workspace/queries';
import {MOD} from './moderationDesign';
import {shareCaseFile, useCaseImage, useCaseLine, useWhose} from './useCase';

// 신고된 것과 신고의 말 (ADR-0241 D7 · D11, 시안 「신고와 차단」 물음 4의 A). 열린 카드와 펴 본 끝난 신고가 함께 쓴다.

/** 신고된 것의 바탕: 대화에서 보던 남의 말풍선이다. */
function useBubbleBox() {
  const {other, radius: corner, padX, padY} = bubbleFor(usePalette(), useBubbleChoice());
  return {box: {backgroundColor: other.bg, borderRadius: corner, paddingHorizontal: padX, paddingVertical: padY}, ink: {color: other.fg}};
}

/** `headRef`는 카드의 첫 자리다. 앞 카드가 빠지면 화면 읽기의 초점이 여기로 온다. */
export function CaseHead({c, headRef}: {c: DeskCase; headRef?: React.Ref<View>}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const now = useNow();
  const where = useCaseLine(c, now);
  const {directory} = useWhose(c);
  const late = isLate(c, now) ? t('moderation.desk.late') : null;
  return (
    <View ref={headRef} accessible accessibilityRole="header" accessibilityLabel={[c.whose.name, where, late].filter(Boolean).join(', ')} style={styles.head}>
      <Avatar directory={directory} memberId={c.whose.memberId} size={MOD.face} ground="muted" />
      <View style={styles.headText}>
        <Text numberOfLines={1} style={[styles.name, c.whose.agent && styles.agent]} testID="case-name">
          {c.whose.name}
        </Text>
        <Sentence style={styles.small}>{where}</Sentence>
      </View>
      {late === null ? null : <StatusChip tone="warn" label={late} testID="case-late" />}
    </View>
  );
}

export function CaseContent({c}: {c: DeskCase}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  return (
    <>
      {c.copies.map(copy => {
        const mark = caseMark(c, copy);
        return (
          <View key={copy.reports[0]!.id} style={styles.stack}>
            {c.kind === 'message' ? <Said c={c} copy={copy} /> : <Subject c={c} copy={copy} />}
            {mark === null ? null : <StatusChip tone="neutral" label={t(mark.key, mark.values as never)} testID="case-mark" />}
            {copy.reports.map(report => {
              const reason = t(caseReasonKey(report.reason));
              const by = reportedBy(c, report);
              const who = t(by.key, by.values as never);
              return (
                <View key={report.id} accessible accessibilityLabel={[reason, who, report.note].filter(Boolean).join(', ')} style={styles.why} testID="case-report">
                  <StatusChip tone="neutral" label={reason} />
                  <View style={styles.whyText}>
                    <Sentence style={styles.small}>{who}</Sentence>
                    {report.note === undefined ? null : <Sentence style={styles.note}>{report.note}</Sentence>}
                  </View>
                </View>
              );
            })}
          </View>
        );
      })}
      {c.notes.length === 0 ? null : (
        <View style={styles.notes} testID="case-notes">
          {c.notes.map((note, index) => (
            <View key={index} style={styles.memo}>
              <View style={styles.memoMark}><Image source={MODERATION_ICONS.note} style={styles.memoIcon} accessibilityElementsHidden /></View>
              <Sentence style={[styles.small, styles.memoText]}>
                <Text style={styles.memoBy}>{note.by ?? t('workItems.person.unknown')}</Text> {note.text}
              </Sentence>
            </View>
          ))}
        </View>
      )}
    </>
  );
}

/** 신고한 때의 글. 꾸밈말도 링크도 풀지 않는다: 쓴 그대로를 보고 정하는 자리이고, 여기서 눌러 나갈 곳이 있으면 안 된다. */
function Said({c, copy}: {c: DeskCase; copy: CaseCopy}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const bubble = useBubbleBox();
  const t = useFormatMessage();
  return (
    <View style={[styles.said, bubble.box, styles.tail]} testID="case-said">
      {copy.body === '' ? null : <Folded text={copy.body} ink={bubble.ink} />}
      {copy.edited ? <Text style={styles.quiet}>{t('timeline.edited.mark')}</Text> : null}
      {copy.cardWords.length === 0 ? null : (
        <View style={styles.cardWords}>
          <Sentence style={styles.quiet}>{t('moderation.desk.cardWords')}</Sentence>
          {copy.cardWords.map((word, index) => <Sentence key={index} style={[styles.body, bubble.ink]}>{word}</Sentence>)}
        </View>
      )}
      {copy.files.map(file => <CaseFileRow key={file.id} caseId={c.id} file={file} />)}
    </View>
  );
}

/** 이보다 긴 글은 앞의 몇 줄만 세운다(웹 `CARD_FOLD`와 같은 값). 단추까지 몇 화면을 굴리지 않게. */
const LONG = 8;
const SHORT = 4;

function Folded({text, ink}: {text: string; ink: {color: string}}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const [open, setOpen] = useState(false);
  const lines = text.split('\n');
  const long = lines.length > LONG;
  return (
    <>
      <Sentence style={[styles.body, ink]}>{long && !open ? lines.slice(0, SHORT).join('\n') : text}</Sentence>
      {long ? (
        <View style={styles.start}>
          <QuietButton
            size="small"
            flush="start"
            label={open ? t('timeline.fold.collapse') : `${lines.length - SHORT}${t('timeline.fold.moreSuffix')}`}
            expanded={open}
            onPress={() => setOpen(!open)}
            testID="case-fold"
          />
        </View>
      ) : null}
    </>
  );
}

/** 신고된 사람이나 이모티콘. 이름과 그림은 신고한 때의 것이고, 아이디와 역할은 지금의 명부다. */
function Subject({c, copy}: {c: DeskCase; copy: CaseCopy}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const bubble = useBubbleBox();
  const {workspaceId} = useSession();
  const t = useFormatMessage();
  const labels = useRoleLabels(workspaceId);
  const {member} = useWhose(c);
  const picture = useCaseImage(c.id, copy.pictureId).data;
  const person = c.kind === 'member';
  // 사진이 없던 사람에게 지금의 사진을 대신 보이지 않는다: 신고된 것은 그때의 모습이다.
  const plain = useMemo(() => makeDirectory(member === null ? [] : [{...member, avatarUrl: undefined}]), [member]);
  const now = person && member !== null ? [`@${member.handle}`, c.whose.agent ? t('moderation.desk.agent') : roleLabel(member, labels, t)].filter(Boolean).join(' · ') : null;
  return (
    <View accessible accessibilityLabel={[copy.name, now].filter(Boolean).join(', ')} style={[styles.subject, bubble.box]} testID="case-subject">
      {picture !== undefined ? (
        <Image source={{uri: picture}} resizeMode={person ? 'cover' : 'contain'} style={person ? [styles.face, c.whose.agent && styles.faceAgent] : styles.picture} testID="case-picture" />
      ) : person ? (
        <Avatar directory={plain} memberId={c.whose.memberId} size={MOD.face} />
      ) : (
        <View style={[styles.picture, styles.pictureEmpty]} />
      )}
      <View style={styles.subjectText}>
        <Text numberOfLines={2} style={[styles.subjectName, bubble.ink]}>{copy.name}</Text>
        {now === null ? null : <Text style={styles.quiet}>{now}</Text>}
      </View>
    </View>
  );
}

/** 글에 붙었던 파일. 그림도 누를 때만 보인다: 신고된 그림이 저절로 펼쳐지지 않게. 그 밖의 파일은 공유 시트로 넘긴다. */
function CaseFileRow({caseId, file}: {caseId: string; file: CaseFile}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {workspaceId} = useSession();
  const t = useFormatMessage();
  const image = showsInlinePreview(file);
  const [open, setOpen] = useState(false);
  const picture = useCaseImage(caseId, open ? file.id : undefined);
  const [ratio, setRatio] = useState(1);
  const [state, setState] = useState<'rest' | 'busy' | 'failed'>('rest');
  const share = () => {
    setState('busy');
    shareCaseFile(workspaceId, caseId, file).then(() => setState('rest'), () => setState('failed'));
  };
  return (
    <View style={styles.file}>
      <OutlineButton
        size="small"
        label={`${file.name} · ${formatBytes(file.sizeBytes)}`}
        busy={state === 'busy' || (open && picture.isLoading)}
        expanded={image ? open : undefined}
        onPress={() => (image ? setOpen(!open) : share())}
        testID="case-file"
      />
      {open && picture.data !== undefined ? (
        <Image
          accessible
          accessibilityRole="image"
          accessibilityLabel={file.name}
          source={{uri: picture.data}}
          resizeMode="contain"
          onLoad={({nativeEvent: {source}}) => {
            if (source.width > 0 && source.height > 0) setRatio(source.width / source.height);
          }}
          style={[styles.image, {aspectRatio: ratio}]}
          testID="case-image"
        />
      ) : null}
      {state === 'failed' || (open && picture.isError) ? (
        <Sentence accessibilityRole="alert" style={styles.failed}>{t('attachments.lightbox.downloadFailed')}</Sentence>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    stack: {gap: space.md},
    small: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    quiet: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    body: {fontSize: font.body, lineHeight: line.body},
    start: {alignItems: 'flex-start'},
    head: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.md},
    headText: {flex: 1, minWidth: MOD.textMin},
    name: {fontSize: font.body, lineHeight: line.heading, fontWeight: '700', color: color.text},
    agent: {color: color.agent},
    said: {alignSelf: 'flex-start', maxWidth: '100%', gap: space.sm},
    tail: {borderBottomLeftRadius: space.xs},
    cardWords: {gap: space.xs},
    file: {alignItems: 'flex-start', gap: space.sm},
    image: {width: '100%', maxHeight: MOD.imageMax, borderRadius: radius.badge},
    failed: {fontSize: font.label, lineHeight: line.label, color: color.danger},
    subject: {alignSelf: 'flex-start', maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: space.md},
    subjectText: {flexShrink: 1},
    subjectName: {fontSize: font.body, lineHeight: line.heading, fontWeight: '600'},
    face: {width: MOD.face, height: MOD.face, borderRadius: radius.pill},
    faceAgent: {borderRadius: radius.badge},
    picture: {width: MOD.picture, height: MOD.picture, borderRadius: radius.badge},
    pictureEmpty: {backgroundColor: color.surfaceMuted},
    why: {flexDirection: 'row', alignItems: 'flex-start', gap: space.sm},
    whyText: {flex: 1, minWidth: 0},
    note: {fontSize: font.label, lineHeight: line.label, color: color.text},
    notes: {gap: space.sm},
    memo: {flexDirection: 'row', gap: space.sm},
    // 첫 줄의 높이다. 메모가 길어져도 연필은 첫 줄에 선다.
    memoMark: {height: line.label, justifyContent: 'center'},
    memoIcon: {width: MODERATION_ICON_SIZE.note, height: MODERATION_ICON_SIZE.note, tintColor: color.textMuted},
    memoText: {flex: 1},
    memoBy: {fontWeight: '600', color: color.text},
  });
