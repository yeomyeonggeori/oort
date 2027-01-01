import {HARNESS_BRAIN, HARNESS_LABEL} from '@momo/core/features/onboarding/aiConnect';
import {listProjectWork, projectQueryKeys} from '@momo/core/features/projects/api';
import type {Project} from '@momo/core/features/projects/model';
import {canStopPane, paneSections, paneStatus, type PaneRow} from '@momo/core/features/projects/panes';
import {execution} from '@momo/core/features/projects/paneStops';
import {splitProposals} from '@momo/core/features/projects/work';
import {takesFinalForm} from '@momo/core/lib/koreanParticle';
import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Image, ScrollView, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {DangerButton, LoadingState, OutlineButton, QuietButton, Screen, STACK_PILL_SCALE} from '../../design/atoms';
import {AI_CONNECT_ICONS, CONV_ICONS, DEVICE_ICONS, HOME_ICONS, SHEET_ICONS} from '../../design/icons';
import {BackCircle} from '../../design/SheetChrome';
import {GroupCard, ListRow} from '../../design/sheetParts';
import {LiftedPressable} from '../../design/LiftedPress';
import {useStyles, useTheme} from '../../design/theme';
import {font, HOME_PANE, homeLook, PRESSED_OPACITY, radius, SHEET, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {Canvas, coveredProps} from '../../shell/ShellChrome';
import {PressModal} from '../conversation/pressLayer';
import type {HomePanes} from '../home/latest/useHomePanes';
import {useWorkWords} from '../workItems/useWorkWords';
import {useDirectory} from '../workspace/queries';
import {ProjectDialog, type Dialog} from './ProjectDialog';
import type {PhoneProjects} from './useProjectPanes';

// 공식 그림 두 장(ADR-0193 D28). 색과 모양을 고치지 않는다.
const CODEX = {light: require('../../design/brand/agents/codex-light.png'), dark: require('../../design/brand/agents/codex-dark.png')};
const TILE = HOME_PANE.groupFace;
const INSET = TILE + space.md - SHEET.iconGap;
const STATUS = {
  needs_input: 'workItems.panes.needsInput', working: 'workItems.panes.working', failed: 'workItems.panes.failed',
  done: 'workItems.activity.finished', stopping: 'workItems.panes.stopping', checking: 'workItems.panes.checking',
  off: 'workItems.panes.off', running: 'workItems.panes.running',
} as const;
type Status = ReturnType<typeof paneStatus>;

function Mark({rows}: {rows: PaneRow[]}) {
  const {scheme} = useTheme();
  const styles = useStyles(buildStyles);
  const tool = rows[0]?.tool;
  return (
    <View style={styles.mark} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {rows.length >= 3 && <View style={[styles.behind, styles.third]} />}
      {rows.length >= 2 && <View style={styles.behind} />}
      <View style={[styles.tile, rows.length > 1 && styles.front, tool === 'claude_code' && styles.claude, tool === 'codex' && styles.framed]}>
        {tool === 'claude_code' ? <Image source={require('../../design/brand/agents/claude.png')} style={styles.logo} />
          : tool === 'codex' ? <Image source={scheme === 'dark' ? CODEX.dark : CODEX.light} style={styles.codex} />
          : <Image source={tool ? CONV_ICONS.terminal : HOME_ICONS.layers} style={tool ? styles.shell : styles.icon} />}
      </View>
    </View>
  );
}

function StatusMark({status, detail}: {status: Status; detail?: boolean}) {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  if (!status) return null;
  const label = formatMessage(STATUS[status]);
  if (!detail && (status === 'working' || status === 'done' || status === 'failed')) {
    const source = status === 'working' ? CONV_ICONS.more : status === 'done' ? SHEET_ICONS.check : SHEET_ICONS.close;
    return <Image source={source} style={[styles.icon, status === 'done' && styles.done, status === 'failed' && styles.failed]} accessibilityLabel={label} />;
  }
  return (
    <Text style={[styles.meta, status === 'needs_input' && styles.need,
      status === 'done' && styles.good, status === 'failed' && styles.error]}>{label}</Text>
  );
}

function useToolName(row?: PaneRow) {
  const formatMessage = useFormatMessage();
  return !row ? '' : row.tool === 'shell' ? formatMessage('workItems.panes.terminal')
    : row.tool === 'codex' ? HARNESS_BRAIN.codex : HARNESS_LABEL.claude;
}

function PaneLine({project, rows, onPress}: {project?: Project; rows: PaneRow[]; onPress: () => void}) {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {width, fontScale} = useWindowDimensions();
  const first = rows[0];
  const title = project?.name ?? first.label;
  const privateLabel = project?.personalOwnerId ? formatMessage('workItems.panes.personal') : '';
  const status = paneStatus(rows);
  const tool = useToolName(first);
  const long = fontScale >= STACK_PILL_SCALE || width <= 340 || status === 'checking';
  const device = project ? undefined : first.hostAlias;
  const label = [title, privateLabel, tool, device, status && formatMessage(STATUS[status])].filter(Boolean).join(', ');
  return (
    <LiftedPressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
      style={({pressed}) => [styles.row, pressed && styles.pressed]} testID={project ? 'project-' + project.id : 'pane-' + first.id}>
      <View style={[styles.rowContents, status === 'off' && styles.dim]}>
        <Mark rows={rows} />
        <View style={styles.words}>
          <View style={styles.titleLine}>
            <Text style={styles.title}>{title}</Text>
            {privateLabel ? <Image source={HOME_ICONS.lock} style={styles.smallIcon} /> : null}
          </View>
          {device && first.projectId ? (
            <View style={styles.titleLine}><Image source={AI_CONNECT_ICONS.laptop} style={styles.smallIcon} /><Text style={styles.meta}>{device}</Text></View>
          ) : null}
          {long && <StatusMark status={status} />}
        </View>
      </View>
      {!long && <View style={styles.status}><StatusMark status={status} /></View>}
      <Image source={SHEET_ICONS.chevron} style={styles.chevron} />
    </LiftedPressable>
  );
}

function Identity({pane}: {pane: PaneRow}) {
  const styles = useStyles(buildStyles);
  const tool = useToolName(pane);
  return (
    <View style={styles.subject} accessible accessibilityLabel={[pane.label, tool, pane.hostAlias].join(', ')}>
      <Mark rows={[pane]} />
      <View style={styles.words}>
        <Text style={styles.title}>{pane.label}</Text>
        <View style={styles.identity}>
          <Text style={styles.meta}>{tool} ·</Text>
          <View style={styles.titleLine}><Image source={AI_CONNECT_ICONS.laptop} style={styles.smallIcon} /><Text style={styles.meta}>{pane.hostAlias}</Text></View>
        </View>
      </View>
    </View>
  );
}

function Notice({model}: {model: PhoneProjects}) {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  if (!model.online) return <Text style={styles.notice}>{formatMessage('workItems.offline.lastList')}</Text>;
  if (model.error) return (
    <View style={styles.note}>
      <Text accessibilityRole="alert" style={styles.error}>{formatMessage('workItems.panes.loadError')}</Text>
      <QuietButton label={formatMessage('workItems.error.retry')} onPress={model.refresh} busy={model.busy} />
    </View>
  );
  return model.writeError ? <Text accessibilityRole="alert" style={styles.error}>{formatMessage('workItems.write.failed')}</Text> : null;
}

function Offline({rows, model}: {rows: PaneRow[]; model: PhoneProjects}) {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {width, fontScale} = useWindowDimensions();
  const narrow = width <= 340 || fontScale >= STACK_PILL_SCALE;
  const devices = new Set(rows.filter(p => p.offline).map(p => p.hostAlias));
  if (!devices.size || !model.online) return null;
  return (
    <View style={[styles.note, narrow && styles.stacked]}>
      <View style={narrow ? styles.devices : styles.words}>
        {[...devices].map(device => (
          <View key={device} style={styles.titleLine}>
            <Image source={AI_CONNECT_ICONS.laptop} style={styles.smallIcon} />
            <Text style={styles.noteText}>{formatMessage('workItems.panes.deviceOff', {device, josa: takesFinalForm(device) ? 'final' : 'other'})}</Text>
          </View>
        ))}
      </View>
      <OutlineButton size="small" label={formatMessage('workItems.panes.reconnect')} busy={model.busy} onPress={model.refresh} testID="pane-reconnect" />
    </View>
  );
}

function Overview({project, model, open, work, showWork, onOpenItem}: {
  project: Project; model: PhoneProjects; open: (row: PaneRow) => void; work: boolean; showWork: () => void; onOpenItem?: (number: number) => void;
}) {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const {workspaceId, member} = useSession();
  const {directory} = useDirectory(workspaceId);
  const {nowWords} = useWorkWords(directory, member.id);
  const query = useGuardedCachedQuery({
    queryKey: projectQueryKeys.work(workspaceId, project.id), queryFn: () => listProjectWork(workspaceId, project.id),
    refetchOnMount: 'always', keepPrevious: true,
  });
  const items = splitProposals(query.data ?? []).work.filter(item => item.projectId === project.id);
  const rows = model.filtered.filter(row => row.projectId === project.id);
  if (work) {
    const unavailable = query.isError || query.isPaused;
    if (!query.data && !unavailable) return <LoadingState label={formatMessage('common.state.loading')} />;
    return (
      <>
        {unavailable && model.online && (
          <View style={styles.note}>
            <Text style={styles.error}>{formatMessage('workItems.error.load')}</Text>
            <QuietButton label={formatMessage('workItems.error.retry')} busy={query.isFetching} onPress={() => void query.refetch()} />
          </View>
        )}
        {items.length > 0 ? (
          <GroupCard>
            {items.map(item => <ListRow key={item.id} title={item.title} detail={nowWords(item, item.now?.waitsFor)} accessory="chevron"
              onPress={() => onOpenItem?.(item.number)} testID={'project-work-' + item.number} />)}
          </GroupCard>
        ) : !unavailable && <Text style={styles.notice}>{formatMessage('workItems.project.empty')}</Text>}
      </>
    );
  }
  return (
    <>
      {rows.length ? (
        <GroupCard inset={INSET} testID="pane-overview">
          {rows.map(row => <PaneLine key={execution(row)} rows={[row]} onPress={() => open(row)} />)}
        </GroupCard>
      ) : <Text style={styles.notice}>{formatMessage('workItems.panes.none')}</Text>}
      <Offline rows={rows} model={model} />
      <GroupCard>
        <LiftedPressable accessibilityRole="button" onPress={showWork} style={({pressed}) => [styles.row, pressed && styles.pressed]} testID="project-work"
          accessibilityLabel={[formatMessage('workItems.nav.title'), query.data && String(items.length)].filter(Boolean).join(', ')}>
          <View style={styles.rowContents}>
            <View style={styles.plain}><Image source={HOME_ICONS.layers} style={styles.icon} /></View>
            <View style={styles.words}><Text style={styles.title}>{formatMessage('workItems.nav.title')}</Text></View>
          </View>
          {query.data ? <Text style={styles.count}>{items.length}</Text> : null}
          <Image source={SHEET_ICONS.chevron} style={styles.chevron} />
        </LiftedPressable>
      </GroupCard>
    </>
  );
}

function PaneDetail({model, pane, ask}: {model: PhoneProjects; pane: PaneRow; ask: () => void}) {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  return (
    <>
      <View style={styles.detail} testID="pane-detail">
        <Identity pane={pane} />
        <StatusMark status={paneStatus([pane], true)} detail />
        {(pane.failed || model.signError === execution(pane)) && <Text accessibilityRole="alert" style={styles.error}>{formatMessage('workItems.panes.stopError')}</Text>}
      </View>
      <Offline rows={[pane]} model={model} />
      {canStopPane(pane, !model.online) && (
        <OutlineButton dangerInk label={formatMessage('workItems.panes.stop')} onPress={ask} busy={model.signing === execution(pane)}
          disabled={model.signing !== null} testID="pane-stop" />
      )}
    </>
  );
}

type Route = {projectId: string | null; pane?: string; work?: boolean};

export function ProjectPage({model, panes, visible, homeTap, clearance, offerMenu, onOpenItem, waiting}: {
  waiting?: React.ReactNode;
  model: PhoneProjects; panes: HomePanes; visible: boolean; homeTap: number; clearance: number;
  offerMenu?: (open: (() => void) | null) => void; onOpenItem?: (number: number) => void;
}) {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const reduce = useReduceMotionRef();
  const current = panes.pane === 'projects';
  const active = current && visible;
  const [route, setRoute] = useState<Route | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const dismiss = () => {
    setAsking(null);
    setDialog(null);
    setRoute(null);
  };
  const menu = useCallback(() => setDialog({kind: 'menu'}), []);
  useLayoutEffect(() => {
    if (!active || !offerMenu) return;
    offerMenu(menu);
    return () => offerMenu(null);
  }, [active, menu, offerMenu]);
  const list = useRef<ScrollView>(null);
  const offset = useRef(0);
  const lastTap = useRef(homeTap);
  useEffect(() => {
    if (homeTap === lastTap.current) return;
    lastTap.current = homeTap;
    if (!active) return;
    if (Math.abs(offset.current) > space.xs) list.current?.scrollTo({y: 0, animated: !reduce.current});
    else panes.go('people');
  }, [homeTap, active, panes, reduce]);

  const project = model.projects.find(p => p.id === route?.projectId);
  const pane = model.panes.find(p => execution(p) === route?.pane && p.projectId === route.projectId);
  const askingNow = pane && asking === execution(pane) && canStopPane(pane, !model.online);
  const tool = useToolName(pane);
  const state = pane && paneStatus([pane], true);
  const question = formatMessage('workItems.panes.question');
  const effect = formatMessage('workItems.panes.effect');
  const announcement = !active || !pane ? '' : askingNow ? [pane.label, tool, pane.hostAlias, question, effect].join(', ')
    : pane.failed || model.signError === execution(pane) ? formatMessage('workItems.panes.stopError')
    : state === 'off' ? formatMessage('workItems.panes.deviceOff', {device: pane.hostAlias, josa: takesFinalForm(pane.hostAlias) ? 'final' : 'other'})
    : state ? formatMessage(STATUS[state]) : '';
  useEffect(() => {
    if (announcement) AccessibilityInfo.announceForAccessibility(announcement);
  }, [announcement]);
  // Never keep an old label in an open dialog after access or generation changes.
  useEffect(() => {
    if (!askingNow || !active) setAsking(null);
    if (route?.projectId && !project) setRoute(null);
    else if (route?.pane && !pane) setRoute(project ? {projectId: project.id} : null);
  }, [askingNow, active, route, project, pane]);
  const back = () => {
    if (askingNow) setAsking(null);
    else if (dialog) setDialog(null);
    else if (project && (pane || route?.work)) setRoute({projectId: project.id});
    else setRoute(null);
  };
  const open = (p: PaneRow) => setRoute({projectId: p.projectId, pane: execution(p)});
  const overview = (p: Project) => setRoute({projectId: p.id});
  const {sections, remaining, loose, byProject, empty} = paneSections(model);
  const projectRow = (p: Project) => {
    const rows = byProject.get(p.id) ?? [];
    return <PaneLine key={p.id} project={p} rows={rows} onPress={() => rows.length === 1 ? open(rows[0]) : overview(p)} />;
  };
  const all = formatMessage('workItems.panes.all');
  const device = model.device === null ? all : model.devices.get(model.device);
  const more = formatMessage('workItems.panes.add');
  const title = route?.work ? formatMessage('workItems.nav.title') : project?.name ?? formatMessage('workItems.panes.terminal');
  const destination = project && (pane || route?.work) ? project.name : formatMessage('workItems.project.title');
  const page = Boolean(project || pane);
  const overlay = Boolean(dialog || askingNow);
  return (
    <View style={{width: panes.width}} {...coveredProps(!current)} testID="home-pane-projects">
      <ScrollView ref={list} contentContainerStyle={[styles.list, {paddingBottom: clearance + space.xl}]}
        onScroll={e => { offset.current = e.nativeEvent.contentOffset.y; }} scrollsToTop={active && !page} scrollEventThrottle={32}>
        {waiting}
        <View style={styles.bar}>
          <LiftedPressable accessibilityRole="button" accessibilityLabel={device} onPress={() => setDialog({kind: 'devices'})}
            style={({pressed}) => [styles.choose, pressed && styles.pressed]} testID="pane-devices">
            <Image source={model.device === null ? DEVICE_ICONS.all : DEVICE_ICONS.one} style={styles.icon} />
            <Text style={styles.chosen}>{device}</Text>
            <Image source={HOME_ICONS.down} style={styles.chevron} />
          </LiftedPressable>
          <LiftedPressable accessibilityRole="button" accessibilityLabel={more} onPress={menu} style={({pressed}) => [styles.button, pressed && styles.pressed]} testID="pane-menu">
            <Image source={CONV_ICONS.more} style={styles.icon} />
          </LiftedPressable>
        </View>
        <Notice model={model} />
        {!model.ready && !model.error && model.online && <LoadingState label={formatMessage('common.state.loading')} />}
        {model.ready && sections.map(({group, members}) => (
          <View key={group.id}>
            <LiftedPressable accessibilityRole="button" accessibilityLabel={group.name} disabled={model.saving || !model.online}
              accessibilityState={{expanded: !group.collapsed, disabled: model.saving || !model.online}}
              onPress={() => void model.save(group.id, {collapsed: !group.collapsed, clientRequestId: crypto.randomUUID()})}
              style={({pressed}) => [styles.fold, pressed && styles.pressed]} testID={'pane-group-' + group.id}>
              <Text style={styles.group}>{group.name}</Text>
              <Image source={group.collapsed ? SHEET_ICONS.chevron : HOME_ICONS.down} style={styles.chevron} />
            </LiftedPressable>
            {!group.collapsed && members.length > 0 && <GroupCard inset={INSET}>{members.map(projectRow)}</GroupCard>}
          </View>
        ))}
        {model.ready && remaining.length > 0 && <GroupCard style={styles.separate} inset={INSET}>{remaining.map(projectRow)}</GroupCard>}
        {model.ready && loose.length > 0 && (
          <GroupCard style={styles.separate} inset={INSET} testID="pane-loose">
            {loose.map(row => <PaneLine key={execution(row)} rows={[row]} onPress={() => open(row)} />)}
          </GroupCard>
        )}
        {model.ready && empty && (
          <View style={styles.note}>
            <Text style={styles.noteText}>{formatMessage('workItems.panes.empty')}</Text>
            <QuietButton label={formatMessage('workItems.project.create')} onPress={() => setDialog({kind: 'project'})} />
          </View>
        )}
      </ScrollView>
      {active && (page || overlay) && (
        <PressModal onClose={dismiss}>
          {() => (
            <>
              {page && (
                <View style={styles.fill} {...coveredProps(overlay)} onAccessibilityEscape={back}>
                  <Canvas>
                    <Screen onCanvas>
                      <ScrollView key={route?.pane ?? title} contentContainerStyle={[styles.content, {paddingBottom: insets.bottom + space.xl}]}>
                        <View style={styles.head}>
                          <BackCircle label={formatMessage('workItems.panes.back', {destination})} onPress={back} testID="pane-back" />
                          <View style={styles.headMiddle}>
                            <View style={styles.headPill}><Text accessibilityRole="header" style={styles.headTitle}>{title}</Text></View>
                          </View>
                          <View style={styles.button} />
                        </View>
                        <Notice model={model} />
                        {pane ? <PaneDetail model={model} pane={pane} ask={() => setAsking(execution(pane))} />
                          : project ? <Overview project={project} model={model} open={open} onOpenItem={onOpenItem} work={!!route?.work}
                              showWork={() => setRoute({projectId: project.id, work: true})} /> : null}
                      </ScrollView>
                    </Screen>
                  </Canvas>
                </View>
              )}
              {askingNow && pane && (
                <View style={[StyleSheet.absoluteFill, styles.shade]} accessibilityViewIsModal onAccessibilityEscape={back}>
                  <ScrollView style={styles.confirm} contentContainerStyle={styles.confirmBody} bounces={false} testID="pane-confirm">
                    <Identity pane={pane} />
                    <View style={styles.rule} />
                    <Text accessibilityRole="header" style={styles.question}>{question}</Text>
                    <Text style={styles.effect}>{effect}</Text>
                    <DangerButton label={formatMessage('workItems.panes.stop')} testID="pane-confirm-stop" onPress={() => {
                      setAsking(null);
                      void model.stop(pane);
                    }} />
                    <QuietButton label={formatMessage('workItems.create.cancel')} onPress={back} testID="pane-cancel" />
                  </ScrollView>
                </View>
              )}
              {dialog && <ProjectDialog model={model} dialog={dialog} show={setDialog} made={id => {
                model.select(null);
                setDialog(null);
                setRoute({projectId: id});
              }} />}
            </>
          )}
        </PressModal>
      )}
    </View>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  fill: {flex: 1},
  list: {paddingHorizontal: space.md, paddingTop: space.lg},
  bar: {flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingLeft: space.lg},
  choose: {flexShrink: 1, minHeight: TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: space.sm},
  chosen: {flexShrink: 1, fontSize: font.body, fontWeight: '600', color: color.text},
  button: {width: TOUCH_TARGET, height: TOUCH_TARGET, justifyContent: 'center', alignItems: 'center'},
  fold: {minHeight: TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: space.lg},
  group: {flexShrink: 1, fontSize: font.label, fontWeight: '600', color: color.textMuted},
  separate: {marginTop: space.md},
  row: {minHeight: HOME_PANE.tailHeight, paddingHorizontal: SHEET.cardInset, paddingVertical: space.sm, flexDirection: 'row', alignItems: 'center', gap: space.sm},
  subject: {alignSelf: 'stretch', flexDirection: 'row', alignItems: 'center', gap: space.md},
  rowContents: {flex: 1, flexDirection: 'row', alignItems: 'center', gap: space.md},
  dim: {opacity: PRESSED_OPACITY},
  words: {flex: 1, alignItems: 'flex-start', gap: space.xs},
  titleLine: {maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: space.xs},
  title: {color: color.text, fontSize: font.body, flexShrink: 1, fontWeight: '600', letterSpacing: HOME_PANE.nameTracking},
  meta: {color: color.textMuted, fontSize: font.label, flexShrink: 1},
  status: {maxWidth: '40%'},
  need: {fontSize: font.meta, fontWeight: '600', color: color.accentText, backgroundColor: color.accentSurface,
    borderRadius: radius.pill, overflow: 'hidden', paddingVertical: space.xs, paddingHorizontal: space.sm},
  icon: {width: HOME_PANE.icon, height: HOME_PANE.icon, tintColor: color.textMuted},
  smallIcon: {width: HOME_PANE.mark, height: HOME_PANE.mark, tintColor: color.textMuted},
  chevron: {width: HOME_PANE.tailIcon, height: HOME_PANE.tailIcon, tintColor: color.textFaint},
  pressed: {opacity: PRESSED_OPACITY},
  done: {tintColor: color.ok},
  failed: {tintColor: color.danger},
  good: {color: color.ok},
  error: {color: color.danger, fontSize: font.label, flexShrink: 1},
  mark: {width: TILE, height: TILE + space.xs, justifyContent: 'center'},
  behind: {position: 'absolute', left: 2, right: 2, top: 4, height: TILE - space.sm, borderRadius: radius.badge, backgroundColor: color.surfacePressed,
    borderWidth: 1, borderColor: color.textFaint},
  third: {top: 0, left: 4, right: 4},
  tile: {width: TILE, height: TILE - space.xs, borderRadius: radius.badge, backgroundColor: color.surfacePressed, borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border, alignItems: 'center', justifyContent: 'center'},
  front: {marginTop: space.sm, borderColor: color.surface},
  claude: {backgroundColor: color.warnSurface, borderColor: color.warnBorder},
  shell: {width: HOME_PANE.icon, height: HOME_PANE.icon, tintColor: color.ok},
  framed: {backgroundColor: color.surface},
  codex: {width: TILE, height: TILE, resizeMode: 'contain'},
  plain: {width: TILE, alignItems: 'center'},
  count: {color: color.textMuted, fontSize: font.body},
  logo: {width: HOME_PANE.icon, height: HOME_PANE.icon, resizeMode: 'contain'},
  content: {padding: space.md, gap: space.md},
  head: {flexDirection: 'row', alignItems: 'flex-start', gap: space.sm},
  headMiddle: {flex: 1, alignItems: 'center'},
  headPill: {minHeight: TOUCH_TARGET, justifyContent: 'center', paddingHorizontal: space.md, paddingVertical: space.sm,
    backgroundColor: homeLook(color).lift, boxShadow: color.elevationRest, borderRadius: TOUCH_TARGET / 2},
  headTitle: {color: color.text, fontSize: font.body, fontWeight: '600', textAlign: 'center'},
  detail: {backgroundColor: color.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: color.border, borderRadius: radius.card, padding: space.lg, gap: space.md, alignItems: 'flex-start'},
  note: {paddingHorizontal: space.md, paddingVertical: space.sm, flexDirection: 'row', alignItems: 'center', gap: space.sm, flexWrap: 'wrap'},
  stacked: {flexDirection: 'column', alignItems: 'flex-start'},
  devices: {gap: space.xs, alignSelf: 'stretch'},
  noteText: {color: color.textMuted, fontSize: font.label, flexShrink: 1},
  notice: {color: color.textMuted, padding: space.lg, fontSize: font.label},
  identity: {flexDirection: 'row', gap: space.xs, flexWrap: 'wrap', alignItems: 'center'},
  shade: {backgroundColor: color.scrim, alignItems: 'center', justifyContent: 'center', padding: space.xl},
  confirm: {backgroundColor: color.surface, width: '100%', maxWidth: 340, maxHeight: '90%', flexGrow: 0, borderRadius: radius.sheet},
  confirmBody: {padding: space.lg, gap: space.md},
  question: {color: color.text, fontSize: font.heading, fontWeight: '700'},
  effect: {color: color.textMuted, fontSize: font.label},
  rule: {height: StyleSheet.hairlineWidth, backgroundColor: color.border},
});
