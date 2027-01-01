import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PlainMessageKey } from "@momo/core/i18n";
import {
  buildWorkspaceDefaultAppearancePayload,
  resolveWorkspaceDefaultSignal,
  resolveWorkspaceDefaultThemeRef,
  resolveWorkspaceDefaultWallpaperRef,
  workspaceDefaultAppearanceEqual,
  type WorkspaceDefaultAppearance,
} from "@momo/core/design/workspaceDefaultAppearance";
import { CATALOG_IDS } from "@momo/core/design/themeResolve";
import { DEFAULT_THEME_ID, THEME_IDS, type ThemeId } from "@momo/core/design/themes";
import { SIGNAL_PRESET_IDS, type SignalPresetId } from "@momo/core/design/signalIds";
import {
  PRESET_IDS,
  SOLID_IDS,
  WALLPAPER_PRESET_LABEL_KEYS,
  WALLPAPER_SOLID_LABEL_KEYS,
} from "@momo/core/design/wallpaper";
import { patchWorkspaceSettings, type WorkspaceIdentity } from "@momo/core/features/settings/api";
import { errorMessageKey, isWorkspaceOperator } from "@momo/core/features/settings/model";
import { memberFor } from "@momo/core/features/workspace/directory";
import { useSession } from "@/app/session";
import { useDirectory, workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { BlockedReason } from "@/features/common/BlockedReason";
import { Button } from "@/design/ui/button";
import { ListboxSelect, type ListboxOption } from "@/design/ui/listbox-select";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsSection } from "./shell/SettingsSection";
import { Field, SaveButton } from "./SettingsFields";

// =============================================================================
// 설정 › 워크스페이스 › 기본 테마 카드 (ADR-0174 증보 W · 시안 8 C8 · #7478).
//
// 웹과 맥 관리자(소유자 · 관리자)에게만 카드 1개가 서고, 일반 멤버에게는 편집 단추가
// 0개다(아무것도 그리지 않는다). 색 모드(밝게 · 어둡게 · 시스템)는 기기와 사람의
// 성질이라 보내지 않는다(W1).
// =============================================================================

const THEME_LABEL_KEYS: Readonly<Record<ThemeId, PlainMessageKey>> = {
  dawnsky: "settings.workspace.defaultAppearanceThemeDawnsky",
  graphite: "settings.workspace.defaultAppearanceThemeGraphite",
  noeul: "settings.workspace.defaultAppearanceThemeNoeul",
};

const ACCENT_LABEL_KEYS: Readonly<Record<SignalPresetId, PlainMessageKey>> = {
  seongun: "settings.workspace.defaultAppearanceAccentSeongun",
  hongyeom: "settings.workspace.defaultAppearanceAccentHongyeom",
  hyeseong: "settings.workspace.defaultAppearanceAccentHyeseong",
  gamram: "settings.workspace.defaultAppearanceAccentGamram",
};

function catalogDisplayName(id: string): string {
  return id
    .split("-")
    .map((part) => (part.length > 0 ? part[0].toUpperCase() + part.slice(1) : part))
    .join(" ");
}

interface DraftState {
  theme: string;
  accent: string;
  wallpaper: string;
}

function draftFromStored(stored: WorkspaceDefaultAppearance | undefined): DraftState {
  const theme = resolveWorkspaceDefaultThemeRef(stored?.theme);
  const signal = resolveWorkspaceDefaultSignal(stored?.accent);
  const wallpaper = resolveWorkspaceDefaultWallpaperRef(stored?.wallpaper);
  return {
    theme,
    accent: signal && "preset" in signal ? signal.preset : "",
    wallpaper: wallpaper?.id ?? "",
  };
}

export function WorkspaceDefaultAppearanceCard({
  workspaceId,
  defaultAppearance,
  offline,
}: {
  workspaceId: string;
  defaultAppearance: WorkspaceDefaultAppearance | undefined;
  offline: boolean;
}) {
  const { session } = useSession();
  const formatMessage = useFormatMessage();
  const directoryQuery = useDirectory(workspaceId);
  const client = useQueryClient();
  const self = memberFor(directoryQuery.directory, session.member.id);
  const canEdit = isWorkspaceOperator(self?.role);

  const [draft, setDraft] = useState<DraftState>(() => draftFromStored(defaultAppearance));
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const saveStarted = useRef(false);

  useEffect(() => {
    setDraft(draftFromStored(defaultAppearance));
  }, [defaultAppearance]);

  const themeOptions = useMemo<ListboxOption<string>[]>(
    () => [
      ...THEME_IDS.map((id) => ({ value: id, label: formatMessage(THEME_LABEL_KEYS[id]) })),
      ...CATALOG_IDS.map((id) => ({ value: `catalog:${id}`, label: catalogDisplayName(id) })),
    ],
    [formatMessage]
  );

  const accentOptions = useMemo<ListboxOption<string>[]>(
    () => [
      { value: "", label: formatMessage("settings.workspace.defaultAppearanceAccentDefault") },
      ...SIGNAL_PRESET_IDS.map((id) => ({ value: id, label: formatMessage(ACCENT_LABEL_KEYS[id]) })),
    ],
    [formatMessage]
  );

  const wallpaperOptions = useMemo<ListboxOption<string>[]>(
    () => [
      { value: "", label: formatMessage("settings.workspace.defaultAppearanceWallpaperNone") },
      ...SOLID_IDS.map((id) => ({ value: id, label: formatMessage(WALLPAPER_SOLID_LABEL_KEYS[id]) })),
      ...PRESET_IDS.map((id) => ({ value: id, label: formatMessage(WALLPAPER_PRESET_LABEL_KEYS[id]) })),
    ],
    [formatMessage]
  );

  const payload = useMemo(
    () =>
      buildWorkspaceDefaultAppearancePayload({
        theme: draft.theme,
        accent: draft.accent || null,
        wallpaper: draft.wallpaper || null,
      }),
    [draft]
  );

  const storedNormalized = useMemo(
    () =>
      defaultAppearance
        ? buildWorkspaceDefaultAppearancePayload({
            theme: defaultAppearance.theme ?? DEFAULT_THEME_ID,
            accent: defaultAppearance.accent ?? null,
            wallpaper: defaultAppearance.wallpaper ?? null,
          })
        : null,
    [defaultAppearance]
  );

  const dirty = !workspaceDefaultAppearanceEqual(payload, storedNormalized);
  const hasStoredDefault = defaultAppearance !== undefined;

  const save = useMutation({
    mutationFn: (next: WorkspaceDefaultAppearance | null) =>
      patchWorkspaceSettings(workspaceId, { default_appearance: next }),
    onSuccess: (_result, next) => {
      saveStarted.current = false;
      setStatusMessage(
        next === null
          ? formatMessage("settings.workspace.defaultAppearanceCleared")
          : formatMessage("settings.workspace.defaultAppearanceSaved")
      );
      client.setQueryData(
        workspaceIdentityKey(workspaceId),
        (current: WorkspaceIdentity | undefined) => {
          if (!current) return current;
          if (next === null) {
            const copy = { ...current };
            delete copy.defaultAppearance;
            return copy;
          }
          return { ...current, defaultAppearance: next };
        }
      );
    },
    onError: () => {
      saveStarted.current = false;
      setStatusMessage(null);
    },
  });

  if (!canEdit) return null;

  const busy = save.isPending;
  const locked = offline || busy;
  const canSave = dirty && !locked;
  const canReset = (hasStoredDefault || payload !== null) && !locked;

  const handleSave = () => {
    if (!canSave || saveStarted.current) return;
    saveStarted.current = true;
    setStatusMessage(null);
    save.mutate(payload);
  };

  const handleReset = () => {
    if (!canReset || saveStarted.current) return;
    saveStarted.current = true;
    setStatusMessage(null);
    setDraft({ theme: DEFAULT_THEME_ID, accent: "", wallpaper: "" });
    save.mutate(null);
  };

  return (
    <SettingsSection
      title={formatMessage("settings.workspace.defaultAppearanceTitle")}
      description={formatMessage("settings.workspace.defaultAppearanceDescription")}
      testId="workspace-default-appearance-card"
    >
      <form
        className="flex min-w-0 flex-col divide-y divide-line"
        onSubmit={(event) => {
          event.preventDefault();
          handleSave();
        }}
        data-testid="workspace-default-appearance-form"
      >
        <div className="px-4 py-3">
          <Field
            label={formatMessage("settings.workspace.defaultAppearanceThemeLabel")}
            htmlFor="workspace-default-theme"
          >
            <ListboxSelect
              id="workspace-default-theme"
              name="workspace-default-theme"
              aria-labelledby="workspace-default-theme-label"
              placeholder={formatMessage("settings.workspace.defaultAppearanceThemeDawnsky")}
              value={draft.theme}
              disabled={locked}
              options={themeOptions}
              onValueChange={(next) => {
                if (locked) return;
                setStatusMessage(null);
                setDraft((current) => ({ ...current, theme: next }));
              }}
              data-testid="workspace-default-theme"
            />
          </Field>
        </div>

        <div className="px-4 py-3">
          <Field
            label={formatMessage("settings.workspace.defaultAppearanceAccentLabel")}
            htmlFor="workspace-default-accent"
          >
            <ListboxSelect
              id="workspace-default-accent"
              name="workspace-default-accent"
              aria-labelledby="workspace-default-accent-label"
              placeholder={formatMessage("settings.workspace.defaultAppearanceAccentDefault")}
              value={draft.accent}
              disabled={locked}
              options={accentOptions}
              onValueChange={(next) => {
                if (locked) return;
                setStatusMessage(null);
                setDraft((current) => ({ ...current, accent: next }));
              }}
              data-testid="workspace-default-accent"
            />
          </Field>
        </div>

        <div className="px-4 py-3">
          <Field
            label={formatMessage("settings.workspace.defaultAppearanceWallpaperLabel")}
            htmlFor="workspace-default-wallpaper"
          >
            <ListboxSelect
              id="workspace-default-wallpaper"
              name="workspace-default-wallpaper"
              aria-labelledby="workspace-default-wallpaper-label"
              placeholder={formatMessage("settings.workspace.defaultAppearanceWallpaperNone")}
              value={draft.wallpaper}
              disabled={locked}
              options={wallpaperOptions}
              onValueChange={(next) => {
                if (locked) return;
                setStatusMessage(null);
                setDraft((current) => ({ ...current, wallpaper: next }));
              }}
              data-testid="workspace-default-wallpaper"
            />
          </Field>
        </div>

        {offline && (
          <div className="px-4 py-3">
            <p className="text-meta text-ink-muted" data-testid="workspace-default-appearance-offline">
              <BlockedReason frame="changeSetting" />
            </p>
          </div>
        )}

        {save.isError && (
          <div className="px-4 py-3">
            <p className="text-meta text-danger" role="alert" data-testid="workspace-default-appearance-error">
              {formatMessage(errorMessageKey(save.error))}
            </p>
          </div>
        )}

        {statusMessage && !save.isError && (
          <div className="px-4 py-3">
            <p className="text-meta text-ink-muted" role="status" data-testid="workspace-default-appearance-status">
              {statusMessage}
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-3">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!canReset}
            className={cn(!canReset && "opacity-50")}
            onClick={handleReset}
            data-testid="workspace-default-appearance-reset"
          >
            {formatMessage("settings.workspace.defaultAppearanceReset")}
          </Button>
          <SaveButton
            label={formatMessage("common.action.save")}
            canSave={canSave}
            busy={busy}
            onSave={handleSave}
            testId="workspace-default-appearance-save"
          />
        </div>
      </form>
    </SettingsSection>
  );
}
