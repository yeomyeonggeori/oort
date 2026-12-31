import {createProject, listProjects, projectQueryKeys} from '@momo/core/features/projects/api';
import {PROJECT_GOAL_MAX, PROJECT_NAME_MAX, type Project, type ProjectTemplate} from '@momo/core/features/projects/model';
import type {ProjectGroup} from '@momo/core/features/projects/panes';
import {ApiError} from '@momo/core/lib/api';
import {useQueryClient} from '@tanstack/react-query';
import React, {useEffect, useRef, useState} from 'react';
import {Image, KeyboardAvoidingView, ScrollView, StyleSheet, Text, View} from 'react-native';

import {PrimaryButton, QuietButton} from '../../design/atoms';
import {CONV_ICONS, DEVICE_ICONS, HOME_ICONS} from '../../design/icons';
import {ChoiceRow, InputPill, ListRow, RowIcon} from '../../design/sheetParts';
import {LiftedPressable} from '../../design/LiftedPress';
import {useStyles} from '../../design/theme';
import {font, HOME_PANE, PRESSED_OPACITY, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useHoldDraftOnEntry, useRestoredEntryDraft} from '../../lib/entryDrafts';
import {useSession} from '../../session/useSession';
import type {PhoneProjects} from './useProjectPanes';

const TEMPLATES = [
  {kind: 'development', label: 'workItems.project.development'},
  {kind: 'writing', label: 'workItems.project.writing'},
] as const;

export type Dialog = {kind: 'menu' | 'devices' | 'project'} | {kind: 'group'; id: string | null};

export function ProjectDialog({model, dialog, show, made}: {
  model: PhoneProjects; dialog: Dialog; show: (dialog: Dialog | null) => void; made: (id: string) => void;
}) {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const close = () => show(null);
  const group = dialog.kind === 'group' ? model.groups.find(g => g.id === dialog.id) : undefined;
  const editing = dialog.kind === 'project' || dialog.kind === 'group';
  const gone = dialog.kind === 'group' && dialog.id !== null && !group;
  useEffect(() => { if (gone) show(null); }, [gone, show]);
  if (gone) return null;
  return (
    <KeyboardAvoidingView behavior="padding" style={styles.shade} accessibilityViewIsModal onAccessibilityEscape={close}>
      <LiftedPressable style={StyleSheet.absoluteFill} accessible={false} disabled={editing} onPress={close} />
      <ScrollView key={dialog.kind} bounces={false} style={styles.card} keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.body} testID={'pane-dialog-' + dialog.kind}>
        {dialog.kind === 'devices' ? (
          [[null, formatMessage('workItems.panes.all')] as const, ...model.devices].map(([id, name]) => (
            <ChoiceRow key={id ?? 'all'} title={name} selected={model.device === id} leading={<RowIcon source={id === null ? DEVICE_ICONS.all : DEVICE_ICONS.one} />}
              detail={id !== null && model.panes.some(p => p.hostId === id && p.offline) ? formatMessage('workItems.panes.off') : undefined}
              onPress={() => { model.select(id); close(); }} testID={'device-' + (id ?? 'all')} />
          ))
        ) : dialog.kind === 'menu' ? (
          <>
            <ListRow title={formatMessage('workItems.project.create')} leading={<RowIcon source={CONV_ICONS.plus} />}
              onPress={() => show({kind: 'project'})} disabled={!model.ready} testID="pane-new-project" />
            <ListRow title={formatMessage('workItems.panes.newGroup')} leading={<RowIcon source={HOME_ICONS.layers} />}
              onPress={() => show({kind: 'group', id: null})} disabled={!model.ready} testID="pane-new-group" />
            {model.groups.map(g => (
              <ListRow key={g.id} title={g.name} detail={formatMessage('workItems.panes.editGroup')} leading={<RowIcon source={CONV_ICONS.pencil} />}
                onPress={() => show({kind: 'group', id: g.id})} testID={'pane-edit-' + g.id} />
            ))}
          </>
        ) : dialog.kind === 'project' ? (
          <ProjectForm model={model} made={made} />
        ) : <GroupForm model={model} group={group} close={close} />}
        <QuietButton label={formatMessage('workItems.create.cancel')} onPress={close} disabled={model.saving} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function ProjectForm({model, made}: {model: PhoneProjects; made: (id: string) => void}) {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {workspaceId: ws, member} = useSession();
  const draftKey = [ws, member.id, 'new-project'].join('/');
  const draft = useRestoredEntryDraft<{name: string; goal: string; personal: boolean; template: ProjectTemplate}>(draftKey);
  const client = useQueryClient();
  const [name, setName] = useState(draft?.name ?? '');
  const [goal, setGoal] = useState(draft?.goal ?? '');
  const [personal, setPersonal] = useState(draft?.personal ?? false);
  const [template, setTemplate] = useState<ProjectTemplate>(draft?.template ?? 'development');
  const [busy, setBusy] = useState(false);
  useHoldDraftOnEntry(draftKey, () => busy ? undefined : {name, goal, personal, template});
  const [failed, setFailed] = useState(false);
  const sending = useRef(false);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);
  const before = useRef<Set<string> | null>(null);
  const invalid = !model.online || !name.trim();
  const submit = async () => {
    if (invalid || sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailed(false);
    const listKey = projectQueryKeys.list(ws);
    try {
      // The create API has no request id. Check a lost response before retrying.
      const title = name.trim();
      const existing = before.current && (await listProjects(ws)).find(p =>
        !before.current?.has(p.id) && p.myRole === 'lead' && p.name === title && !!p.personalOwnerId === personal);
      if (!shown.current) return;
      before.current ??= new Set(model.projects.map(p => p.id));
      const project = existing ?? (await createProject(ws, {name: title, goal: goal.trim() || null, template, personal})).project;
      client.setQueryData<Project[]>(listKey, old => [project, ...(old ?? []).filter(p => p.id !== project.id)]);
      await client.refetchQueries({queryKey: listKey});
      if (shown.current) made(project.id);
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) before.current = null;
      else void client.invalidateQueries({queryKey: listKey});
      setFailed(true);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <View style={styles.form}>
      <Text accessibilityRole="header" style={styles.title}>{formatMessage('workItems.project.create')}</Text>
      <Text style={styles.label}>{formatMessage('workItems.project.name')}</Text>
      <InputPill autoFocus editable={!busy} accessibilityLabel={formatMessage('workItems.project.name')} maxLength={PROJECT_NAME_MAX}
        value={name} onChangeText={setName} testID="pane-project-name" />
      <Text style={styles.label}>{formatMessage('workItems.project.goal')}</Text>
      <InputPill editable={!busy} accessibilityLabel={formatMessage('workItems.project.goal')} maxLength={PROJECT_GOAL_MAX}
        placeholder={formatMessage('workItems.project.goalHint')} value={goal} onChangeText={setGoal} />
      <ListRow title={formatMessage('workItems.panes.personal')} accessory="toggle" toggle={{value: personal, onValueChange: setPersonal}}
        disabled={busy} leading={<RowIcon source={HOME_ICONS.lock} />} testID="pane-personal" />
      <Text style={styles.label}>{formatMessage('workItems.project.kind')}</Text>
      <View>
        {TEMPLATES.map(({kind, label}) => (
          <ChoiceRow key={kind} title={formatMessage(label)}
            selected={template === kind} onPress={() => setTemplate(kind)} disabled={busy} />
        ))}
      </View>
      {failed || !model.online ? <Text accessibilityRole="alert" style={styles.error}>
        {formatMessage(model.online ? 'workItems.project.createFailed' : 'workItems.offline.writeBlocked')}
      </Text> : null}
      <PrimaryButton label={formatMessage('workItems.create.submit')} disabled={invalid} busy={busy} onPress={() => void submit()} testID="pane-create" />
    </View>
  );
}

function GroupForm({model, group, close}: {model: PhoneProjects; group?: ProjectGroup; close: () => void}) {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {workspaceId, member} = useSession();
  const draftKey = [workspaceId, member.id, 'project-group', group?.id ?? 'new'].join('/');
  const draft = useRestoredEntryDraft<{name: string; ids: string[]; position: number}>(draftKey);
  const initial = group ? model.groups.findIndex(g => g.id === group.id) : model.groups.length;
  const total = model.groups.length + (group ? 0 : 1);
  const [position, move] = useState(Math.min(draft?.position ?? initial, total - 1));
  const [name, setName] = useState(draft?.name ?? group?.name ?? '');
  const [ids, setIds] = useState(draft?.ids ?? group?.projectIds ?? []);
  useHoldDraftOnEntry(draftKey, () => model.saving ? undefined : {name, ids, position});
  const sent = useRef<{body: string; id: string} | null>(null);
  const invalid = !model.online || !name.trim() || initial < 0 || position >= total;
  const submit = async () => {
    if (invalid || model.saving) return;
    const change = {
      ...(group?.name === name.trim() ? {} : {name: name.trim()}),
      ...(!group || position !== initial ? {position} : {}),
      ...(group?.projectIds === ids ? {} : {projectIds: ids.filter(id => model.projects.some(p => p.id === id))}),
    };
    const body = JSON.stringify(change);
    if (sent.current?.body !== body) sent.current = {body, id: crypto.randomUUID()};
    if (await model.save(group?.id ?? null, {...change, clientRequestId: sent.current.id})) close();
  };
  return (
    <View style={styles.form}>
      <Text accessibilityRole="header" style={styles.title}>{formatMessage(group ? 'workItems.panes.editGroup' : 'workItems.panes.newGroup')}</Text>
      <Text style={styles.label}>{formatMessage('workItems.panes.groupName')}</Text>
      <InputPill autoFocus editable={!model.saving} accessibilityLabel={formatMessage('workItems.panes.groupName')}
        value={name} onChangeText={setName} testID="pane-group-name" />
      {group && total > 1 && (
        <View style={styles.position}>
          <Text style={styles.label} accessibilityLiveRegion="polite">{position + 1} / {total}</Text>
          {([-1, 1] as const).map(step => {
            const disabled = position + step < 0 || position + step >= total || model.saving;
            return (
              <LiftedPressable key={step} accessibilityRole="button" accessibilityState={{disabled}} disabled={disabled}
                accessibilityLabel={formatMessage(step === -1 ? 'workItems.project.moveUp' : 'workItems.project.moveDown')}
                style={({pressed}) => [styles.button, (disabled || pressed) && styles.dim]} onPress={() => move(position + step)}>
                <Image source={step === -1 ? CONV_ICONS.chevronUp : HOME_ICONS.down} style={styles.icon} />
              </LiftedPressable>
            );
          })}
        </View>
      )}
      {model.projects.length > 0 && (
        <View>
          <Text style={styles.label}>{formatMessage('workItems.project.title')}</Text>
          {model.projects.map(p => (
            <ChoiceRow key={p.id} title={p.name} many selected={ids.includes(p.id)} disabled={model.saving} testID={'group-choice-' + p.id}
              onPress={() => setIds(old => old.includes(p.id) ? old.filter(id => id !== p.id) : [...old, p.id])} />
          ))}
        </View>
      )}
      {model.writeError || !model.online ? <Text accessibilityRole="alert" style={styles.error}>
        {formatMessage(model.online ? 'workItems.write.failed' : 'workItems.offline.writeBlocked')}
      </Text> : null}
      <PrimaryButton label={formatMessage(group ? 'common.action.save' : 'workItems.create.submit')} disabled={invalid}
        busy={model.saving} onPress={() => void submit()} testID="pane-save-group" />
    </View>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  shade: {flex: 1, backgroundColor: color.scrim, justifyContent: 'center', alignItems: 'center', padding: space.lg},
  card: {backgroundColor: color.surface, width: '100%', maxWidth: 360, maxHeight: '90%', flexGrow: 0, borderRadius: radius.card},
  body: {padding: space.sm},
  form: {padding: space.md, gap: space.sm},
  title: {fontSize: font.heading, fontWeight: '700', color: color.text, marginBottom: space.sm},
  label: {fontSize: font.label, fontWeight: '600', color: color.textMuted},
  error: {fontSize: font.label, color: color.danger},
  position: {flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: space.xs},
  button: {width: TOUCH_TARGET, height: TOUCH_TARGET, alignItems: 'center', justifyContent: 'center'},
  dim: {opacity: PRESSED_OPACITY},
  icon: {width: HOME_PANE.icon, height: HOME_PANE.icon, tintColor: color.text},
});
