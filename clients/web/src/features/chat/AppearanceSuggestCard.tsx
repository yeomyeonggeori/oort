import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Check, Palette } from "lucide-react";
import { APPEARANCE_FIELD_LABEL_KEYS, APPEARANCE_SUGGEST_COPY as COPY, evaluateAppearanceSuggestion, sampleFillStops, type AppearanceValueLabel } from "@momo/core/design/appearanceSuggestModel";
import { effectiveScheme, splitThemeRef, type ThemeRef } from "@momo/core/design/themeResolve";
import { isThemeId, type ThemeModeTokens } from "@momo/core/design/themes";
import { appearanceSuggestionViewer, commandSuggestHead, type AppearanceSuggestionEnvelope } from "@momo/core/features/timeline/commandSuggest";
import { readButtonShape } from "@/design/buttonShape";
import { themeModes, useAppearance, useSystemScheme } from "@/design/theme";
import { paintElement } from "@/design/themes/paint";
import { useUserThemes } from "@/design/userThemes";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { Directory } from "@momo/core/features/workspace/directory";
import { SuggestingAgentFace } from "./SuggestingAgentFace";

// 꾸미기 값 변경 8명령의 읽기 전용 제안 카드(#7904 마11-3a, ADR-0186 C10-2·C10-3·C10-7, ADR-0229 R64·R65).
const TOKEN_CMDS = new Set(["appearance.accent", "appearance.wallpaper", "appearance.buttonColor", "appearance.bubble"]);
const mediaMatch = (q: string) => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(q).matches;

function ColorDot({ hex }: { hex: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => { if (ref.current) paintElement(ref.current, { "--signal": hex }); }, [hex]);
  return <span ref={ref} aria-hidden="true" className="inline-block size-3 shrink-0 rounded-full border border-line-strong bg-signal" />;
}

function ValueText({ label, cat, users }: { label: AppearanceValueLabel; cat: Record<string, string>; users: Map<string, string> }) {
  const t = useFormatMessage();
  if (label.kind === "key") return <span className="min-w-0 break-keep font-medium text-ink">{t(label.key)}</span>;
  if (label.kind === "catalogTheme") return <span className="min-w-0 break-keep font-medium text-ink">{cat[label.id] ?? label.id}</span>;
  if (label.kind === "userTheme") return <span className="min-w-0 break-keep font-medium text-ink">{users.get(label.id) ?? label.id}</span>;
  if (label.kind === "radius") return <span data-numeric="" className="min-w-0 font-medium text-ink">{t("timeline.appearanceCard.radiusPx", { px: label.px })}</span>;
  if (label.kind === "attachment") return <span className="min-w-0 break-keep font-medium text-ink">{t(COPY.chatImage)}</span>;
  const stops = sampleFillStops(label.value), first = stops[0], last = stops[stops.length - 1];
  return <span className="inline-flex min-w-0 flex-wrap items-center gap-1 font-mono text-meta text-ink"><ColorDot hex={first} />{stops.length > 1 && <ColorDot hex={last} />}<span className="min-w-0 break-words">{stops.length > 1 ? `${first} ${label.value.endsWith(":down") ? "↓" : "→"} ${last}` : label.value}</span></span>;
}
export function AppearanceSuggestCard({ envelope, viewerMemberId, directory, authorMemberId }: { envelope: AppearanceSuggestionEnvelope; viewerMemberId: string | undefined; directory?: Directory; authorMemberId?: string }) {
  const t = useFormatMessage(), headingId = useId(), appearance = useAppearance(), systemMode = useSystemScheme(), userThemes = useUserThemes();
  const users = useMemo(() => new Map(userThemes.map((u) => [u.id, u.name])), [userThemes]);
  const isRequester = appearanceSuggestionViewer(envelope, viewerMemberId) === "requester";
  const mode = effectiveScheme(appearance.scheme, themeModes(appearance.theme)) ?? systemMode;
  const needsTokens = isRequester && TOKEN_CMDS.has(envelope.commandId) && !isThemeId(appearance.theme);
  const catalogIds = useMemo(() => (isRequester ? [...new Set([splitThemeRef(appearance.theme), typeof envelope.args.theme === "string" ? splitThemeRef(envelope.args.theme) : null].filter((r) => r?.namespace === "catalog").map((r) => r!.id))] : []), [isRequester, appearance.theme, envelope.args.theme]);
  const [derived, setDerived] = useState<{ key: string; tokens: ThemeModeTokens | null; labels: Record<string, string> } | null>(null);
  const derivedKey = `${appearance.theme}|${mode}|${JSON.stringify(appearance.signal)}|${catalogIds.join(",")}`;
  useEffect(() => {
    if (!needsTokens && catalogIds.length === 0) return;
    let live = true;
    void (async () => {
      try {
        const labels: Record<string, string> = {}, cur = splitThemeRef(appearance.theme);
        let tokens: ThemeModeTokens | null = null;
        if (catalogIds.length > 0 || (needsTokens && cur?.namespace === "catalog")) {
          const m = await import("@momo/core/design/deriveCatalog");
          for (const id of catalogIds) { const e = m.catalogEntry(id); if (e) labels[id] = e.label; }
          if (needsTokens && cur?.namespace === "catalog") tokens = m.deriveCatalogMode(cur.id, mode, appearance.signal)?.tokens ?? null;
        }
        if (needsTokens && cur?.namespace === "user") {
          const u = userThemes.find((x) => x.id === cur.id);
          if (u) tokens = (await import("@momo/core/design/userThemeDerive")).deriveUserThemeMode({ ...u, signal: appearance.signal }, mode).derived?.tokens ?? null;
        }
        if (live) setDerived({ key: derivedKey, tokens, labels });
      } catch { if (live) setDerived({ key: derivedKey, tokens: null, labels: {} }); }
    })();
    return () => { live = false; };
  }, [derivedKey, needsTokens, catalogIds, appearance.theme, appearance.signal, mode, userThemes]);
  const loading = needsTokens && derived?.key !== derivedKey;
  const model = evaluateAppearanceSuggestion(envelope, viewerMemberId, appearance, { systemMode, modesLookup: (ref: ThemeRef) => themeModes(ref), buttonShape: readButtonShape(), reduceTransparency: mediaMatch("(prefers-reduced-transparency: reduce)"), increaseContrast: mediaMatch("(prefers-contrast: more)"), ...(needsTokens ? { tokens: derived?.key === derivedKey ? derived.tokens : null } : {}) });
  if (model === null) return null;
  if (model.kind === "other") {
    const { name, handle } = envelope.forMemberName, oneLine = t("timeline.commandSuggest.oneLineCard", { name: handle ? `${name}(${handle})` : name, what: t(model.titleKey) });
    return <div className="ai-card mt-2 flex min-w-0 flex-col gap-2" data-testid="appearance-suggest" data-viewer="other"><p className="flex min-w-0 items-center gap-2 rounded-lg bg-sheet px-3 py-2 text-meta text-ink-muted" data-testid="appearance-suggest-line"><Palette className="size-4 shrink-0 text-icon" aria-hidden="true" /><span className="min-w-0 flex-1 break-keep">{oneLine}</span></p></div>;
  }
  const initial = [...envelope.agentName.trim()][0]?.toUpperCase() ?? "", cat = derived?.key === derivedKey ? derived.labels : {};
  const state = loading ? "loading" : model.alreadyApplied ? "applied" : model.blockedReasonKey ? "blocked" : "ready";
  return (
    <section aria-labelledby={headingId} className="ai-card mt-2 min-w-0 overflow-hidden rounded-2xl card-edge bg-surface shadow-sm" data-testid="appearance-suggest" data-viewer="requester" data-command={model.commandId} data-state={state}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-2"><SuggestingAgentFace memberId={authorMemberId} directory={directory} initial={initial} /><h3 id={headingId} className="min-w-0 break-keep text-meta font-semibold text-agent">{commandSuggestHead(t, envelope)}</h3></div>
      <div className="flex min-w-0 flex-col gap-2 px-3 py-3">
        <p className="flex min-w-0 items-center gap-2 text-body font-semibold text-ink" data-testid="appearance-suggest-title"><Palette className="size-4 shrink-0 text-icon" aria-hidden="true" /><span className="min-w-0 break-keep">{t(model.titleKey)}</span></p>
        <ul className="flex min-w-0 flex-col gap-2" data-testid="appearance-suggest-items">{model.items.map((item) => <li key={item.field} className="flex min-w-0 flex-col gap-1 rounded-lg bg-sheet px-3 py-2 text-meta">{model.items.length > 1 && <span className="break-keep font-medium text-ink-muted">{t(APPEARANCE_FIELD_LABEL_KEYS[item.field])}</span>}<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"><span className="inline-flex min-w-0 max-w-full items-center gap-1" data-testid="appearance-suggest-current"><span className="shrink-0 whitespace-nowrap text-timestamp text-ink-muted">{t(COPY.current)}</span><ValueText label={item.currentLabel} cat={cat} users={users} /></span><ArrowRight className="size-4 shrink-0 text-ink-muted" aria-hidden="true" /><span className="inline-flex min-w-0 max-w-full items-center gap-1" data-testid="appearance-suggest-proposed"><span className="shrink-0 whitespace-nowrap text-timestamp text-ink-muted">{t(COPY.proposed)}</span><ValueText label={item.proposedLabel} cat={cat} users={users} /></span></div></li>)}</ul>
        {loading ? <p role="status" className="break-keep text-meta text-ink-muted" data-testid="appearance-suggest-loading">{t(COPY.loading)}</p> : model.alreadyApplied ? <p className="flex items-center gap-1 break-keep text-meta font-medium text-ok" data-testid="appearance-suggest-already"><Check className="size-4 shrink-0" aria-hidden="true" /><span>{t(COPY.alreadyApplied)}</span></p> : model.blockedReasonKey ? <p role="status" className="break-keep text-meta text-danger" data-testid="appearance-suggest-blocked">{t(model.blockedReasonKey)}</p> : null}
        {model.clamp && <p className="break-keep text-meta text-ink-muted" data-testid="appearance-suggest-clamp">{t(model.clamp === "min" ? COPY.clampMin : COPY.clampMax)}</p>}
        {model.sideEffects.map((e, i) => <p key={`${e.kind}-${i}`} className="break-keep text-meta text-ink-muted" data-testid="appearance-suggest-side-effect">{e.kind === "scheme" ? t("timeline.appearanceCard.sideEffectScheme", { mode: t(e.to === "dark" ? "settings.themeCard.modeDark" : "settings.themeCard.modeLight") }) : t(e.kind === "theme" ? COPY.sideEffectTheme : COPY.sideEffectGlass)}</p>)}
      </div>
      <p className="break-keep border-t border-line px-3 py-2 text-meta text-ink-muted" data-testid="appearance-suggest-device-note">{t(COPY.readOnlyNote)}</p>
    </section>
  );
}
