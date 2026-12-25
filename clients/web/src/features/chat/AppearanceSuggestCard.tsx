import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { ArrowRight, Check, Palette } from "lucide-react";
import {
  APPEARANCE_FIELD_LABEL_KEYS,
  APPEARANCE_SUGGEST_COPY as COPY,
  appearanceSuggestionPatch,
  sampleFillStops,
  type AppearanceChangeItem,
  type AppearanceValueLabel,
} from "@momo/core/design/appearanceSuggestModel";
import { SIGNAL_PRESETS } from "@momo/core/design/signal";
import { isSignalPresetId } from "@momo/core/design/signalIds";
import { splitThemeRef } from "@momo/core/design/themeResolve";
import { formatTryOnRemaining, tryOnRemainingMs } from "@momo/core/design/themeTryOn";
import { THEMES, isThemeId, type Mode, type ThemeModeTokens } from "@momo/core/design/themes";
import { appearanceSuggestionViewer, commandSuggestHead, type AppearanceSuggestionEnvelope } from "@momo/core/features/timeline/commandSuggest";
import type { Directory } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { useAppearance, useSystemScheme, type AppearanceState } from "@/design/theme";
import {
  endThemeTryOn,
  startSuggestionTryOn,
  suggestionKey,
  undoLastAppliedTheme,
  useAppliedUndo,
  useThemeTryOn,
  type SuggestionTryOnSource,
} from "@/design/themeTryOn";
import { paintElement } from "@/design/themes/paint";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { useUserThemes } from "@/design/userThemes";
import { applySuggestion } from "@/features/settings/appearance/applySuggestion";
import { focusRowStation } from "@/features/timeline/rowFocus";
import { HOLD_BELOW_ATTRIBUTE, foldInPlace } from "@/features/timeline/scrollHold";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { deriveSuggestionTokens, judgeSuggestion, suggestionMode, suggestionNeedsTokens } from "./appearanceSuggestJudge";
import { SuggestingAgentFace } from "./SuggestingAgentFace";

// =============================================================================
// 꾸미기 값 변경 8명령의 제안 카드 (#7904 · #8095 시안 C, ADR-0186 C10-2 · C10-3 · C10-7, ADR-0229 R64 · R65).
//
// 1. **바꾸는 것은 사람의 누름뿐이다.** 카드가 도착하거나 그려지는 것으로는 아무것도 저장하지 않는다. 「입어 보기」는 메모리에만,
//    「적용」은 이 기기의 모양 기록에만 쓴다(서버 쓰기 0건).
// 2. **카드는 제 상태를 기억하지 않는다.** 접힘은 「저장된 모양이 이미 제안 값인가」, 「되돌리기」는 「방금 적용한 것이 이 글의 제안인가」를
//    저장소에서 읽은 결과다. 그래서 화면 밖에 다녀오거나 새로 고쳐도, 대화와 스레드에 함께 서도, 설정에서 바꿔도 같은 사실을 말한다.
//    카드가 드는 것은 1.6초 동안 보이는 결과 한 줄뿐이다.
// 3. **눌러도 아무 일이 없는 단추를 두지 않는다.** 웹이 저장하거나 그릴 자리가 없는 값(`appearanceSuggestionPatch`가 `null`)과 잠긴 값은
//    단추 없이 값과 까닭만 보이고, 돌아갈 직전 값이 없으면 「되돌리기」가 없다.
// =============================================================================

/** 적용 · 되돌리기 결과가 그 자리에 머무는 시간(ADR-0186 C10-3 5). */
const RESULT_MS = 1600;

/** 접힌 줄이 이름만으로 뜻이 서는 항목. 나머지는 「글자 크기 「크게」」처럼 항목 이름을 앞에 붙인다. */
const NAMED_FIELDS: ReadonlySet<AppearanceChangeItem["field"]> = new Set(["theme", "accent"]);

function ColorDot({ hex }: { hex: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (ref.current) paintElement(ref.current, { "--signal": hex });
  }, [hex]);
  return <span ref={ref} aria-hidden="true" className="inline-block size-3 shrink-0 rounded-full border border-line-strong bg-signal" />;
}

/** 강조색 값의 점. 색을 아직 못 읽는 테마의 「테마 기본」은 점을 그리지 않는다. */
function accentHex(value: string | number, appearance: AppearanceState, mode: Mode, tokens: ThemeModeTokens | null): string | null {
  if (isSignalPresetId(value)) return SIGNAL_PRESETS[value][mode];
  if (value !== "dawn") return String(value);
  if (isThemeId(appearance.theme)) return THEMES[appearance.theme][mode].color.signal;
  return appearance.signal === null ? (tokens?.color.signal ?? null) : null;
}

type ValueNames = { readonly catalog: Readonly<Record<string, string>>; readonly users: ReadonlyMap<string, string> };

function useValueText(names: ValueNames): (label: AppearanceValueLabel) => string {
  const t = useFormatMessage();
  return (label) => {
    if (label.kind === "key") return t(label.key);
    if (label.kind === "catalogTheme") return names.catalog[label.id] ?? label.id;
    if (label.kind === "userTheme") return names.users.get(label.id) ?? label.id;
    if (label.kind === "radius") return t("timeline.appearanceCard.radiusPx", { px: label.px });
    if (label.kind === "attachment") return t(COPY.chatImage);
    const stops = sampleFillStops(label.value);
    return stops.length > 1 ? `${stops[0]} ${label.value.endsWith(":down") ? "↓" : "→"} ${stops[stops.length - 1]}` : label.value;
  };
}

function Value({ tag, label, text, hex, testId }: { tag: string; label: AppearanceValueLabel; text: string; hex: string | null; testId: string }) {
  const stops = label.kind === "color" ? sampleFillStops(label.value) : null;
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1" data-testid={testId}>
      <span className="shrink-0 whitespace-nowrap text-timestamp text-ink-muted">{tag}</span>
      {stops ? (
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1 font-mono text-meta text-ink">
          <ColorDot hex={stops[0]!} />
          {stops.length > 1 && <ColorDot hex={stops[stops.length - 1]!} />}
          <span className="min-w-0 break-words">{text}</span>
        </span>
      ) : (
        <>
          {hex !== null && <ColorDot hex={hex} />}
          <span className="min-w-0 break-keep font-medium text-ink" data-numeric={label.kind === "radius" ? "" : undefined}>
            {text}
          </span>
        </>
      )}
    </span>
  );
}

/** 테마 카탈로그의 이름. 한 번 읽은 이름은 모양이 바뀌어도 지우지 않는다(접힌 줄의 글이 id로 깜박이지 않게). */
function useCatalogNames(refs: readonly unknown[]): Readonly<Record<string, string>> {
  const [names, setNames] = useState<Readonly<Record<string, string>>>({});
  const missing = refs
    .map((ref) => (typeof ref === "string" ? splitThemeRef(ref) : null))
    .flatMap((ref) => (ref?.namespace === "catalog" && !(ref.id in names) ? [ref.id] : []))
    .join(" ");
  useEffect(() => {
    if (missing === "") return;
    let live = true;
    import("@momo/core/design/deriveCatalog").then(
      ({ catalogEntry }) => {
        if (live) setNames((prev) => ({ ...prev, ...Object.fromEntries(missing.split(" ").map((id) => [id, catalogEntry(id)?.label ?? id])) }));
      },
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [missing]);
  return names;
}

/** 지금 테마의 파생 색. `undefined`는 아직 재는 중이고 `null`은 못 읽었다는 뜻이다(판정은 잠근다). */
function useSuggestionTokens(needed: boolean, appearance: AppearanceState, mode: Mode): ThemeModeTokens | null | undefined {
  const userThemes = useUserThemes();
  const [byLook, setByLook] = useState<Readonly<Record<string, ThemeModeTokens | null>>>({});
  const look = `${appearance.theme}|${mode}|${JSON.stringify(appearance.signal)}`;
  useEffect(() => {
    if (!needed) return;
    let live = true;
    void deriveSuggestionTokens(appearance, mode, userThemes).then((tokens) => {
      if (live) setByLook((prev) => ({ ...prev, [look]: tokens }));
    });
    return () => {
      live = false;
    };
  }, [needed, appearance, mode, look, userThemes]);
  return needed ? byLook[look] : null;
}

function TryingLine({ expiresAtMs }: { expiresAtMs: number }) {
  const t = useFormatMessage();
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <>{t("attachments.themeCard.tryingOnFoot", { remaining: formatTryOnRemaining(tryOnRemainingMs(expiresAtMs, nowMs)).text })}</>;
}

export interface AppearanceSuggestCardProps {
  envelope: AppearanceSuggestionEnvelope;
  /** 제안이 온 글. 같은 글의 카드는 어디에 서도 한 상태를 말한다. */
  messageId: string;
  viewerMemberId: string | undefined;
  directory?: Directory;
  authorMemberId?: string;
}

export function AppearanceSuggestCard({ envelope, messageId, viewerMemberId, directory, authorMemberId }: AppearanceSuggestCardProps) {
  const t = useFormatMessage();
  const headingId = useId();
  const appearance = useAppearance();
  const systemMode = useSystemScheme();
  const userThemes = useUserThemes();
  const tryOn = useThemeTryOn();
  const undo = useAppliedUndo();
  const requester = appearanceSuggestionViewer(envelope, viewerMemberId) === "requester";
  const mode = suggestionMode(appearance, systemMode);
  const tokens = useSuggestionTokens(requester && suggestionNeedsTokens(envelope, appearance), appearance, mode);
  const model = judgeSuggestion(envelope, viewerMemberId, appearance, systemMode, tokens ?? null);

  const sourceKey = suggestionKey(messageId);
  const trying = tryOn?.source.key === sourceKey ? tryOn : null;
  const patch = model?.kind === "change" ? appearanceSuggestionPatch(model, appearance) : null;
  const applied = model?.kind === "change" && patch !== null && model.alreadyApplied && trying === null;
  const previous = applied && undo?.sourceKey === sourceKey ? undo.previous.shown : null;
  const phase = trying !== null ? "trying" : applied ? "applied" : "offer";

  const catalog = useCatalogNames(requester ? [appearance.theme, envelope.args.theme, previous?.theme] : []);
  const users = useMemo(() => new Map(userThemes.map((theme) => [theme.id, theme.name])), [userThemes]);
  const valueText = useValueText({ catalog, users });

  const [notice, setNotice] = useState<"applied" | "reverted" | null>(null);
  const [failure, setFailure] = useState<PlainMessageKey | null>(null);
  const fold = useRef<HTMLDivElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  /** 초점이 이 카드의 단추에 있다. 단추가 DOM에서 빠질 때는 소식이 오지 않으므로 그 전에 적어 둔다. */
  const focusInside = useRef(false);
  const busy = useRef(false);

  // 이 카드가 선 채로 적용되면(이 카드 · 머리 알약 · 같은 글의 다른 카드) 결과를 말한다. 이미 적용된 카드가 새로 그려질 때는 말하지 않는다.
  const revertible = previous !== null;
  const wasRevertible = useRef(revertible);
  useLayoutEffect(() => {
    if (revertible && !wasRevertible.current) setNotice("applied");
    wasRevertible.current = revertible;
  }, [revertible]);
  useEffect(() => {
    if (notice === null) return;
    const id = setTimeout(() => setNotice(null), RESULT_MS);
    return () => clearTimeout(id);
  }, [notice]);
  // 접히거나 펴지기 시작한다고 대화에 알려 읽던 글을 붙든다. 카드가 읽던 자리보다 위면 움직임 없이 한 번에 바꾼다. 그 표식은 이번 한 번만의
  // 것이라 그린 뒤 바로 뗀다: 남겨 두면 다음에 눌러 접을 때도 움직임이 없고, 다른 카드가 펴지는 것과 한 프레임에 겹친다.
  const drawn = useRef(false);
  useLayoutEffect(() => {
    const node = fold.current;
    const first = !drawn.current;
    drawn.current = true;
    if (first || node === null || !foldInPlace(node)) return;
    node.setAttribute("data-instant", "");
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => node.removeAttribute("data-instant"));
    });
    return () => {
      cancelAnimationFrame(frame);
      node.removeAttribute("data-instant");
    };
  }, [applied]);
  // 누른 단추가 사라지면 초점을 이 카드의 첫 단추로 옮긴다. 대화는 움직이지 않는다.
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    foot.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [phase]);
  // 누르지 않았는데 초점을 든 단추가 사라지면(다른 창이 모양을 바꿔 「되돌리기」가 물러남) 이 글의 줄이 받는다.
  useLayoutEffect(() => {
    const line = foot.current;
    if (line === null || !focusInside.current || line.contains(document.activeElement)) return;
    focusInside.current = false;
    const row = line.closest<HTMLElement>('[data-testid="timeline-message"]');
    if (row !== null && document.activeElement === document.body) focusRowStation(row);
  });

  if (model === null) return null;
  if (model.kind === "other") {
    const { name, handle } = envelope.forMemberName;
    return (
      <div className="ai-card mt-2 flex min-w-0 flex-col gap-2" data-testid="appearance-suggest" data-viewer="other">
        <p className="flex min-w-0 items-center gap-2 rounded-lg bg-sheet px-3 py-2 text-meta text-ink-muted" data-testid="appearance-suggest-line">
          <Palette className="size-4 shrink-0 text-icon" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-keep">
            {t("timeline.commandSuggest.oneLineCard", { name: handle ? `${name}(${handle})` : name, what: t(model.titleKey) })}
          </span>
        </p>
      </div>
    );
  }

  const loading = tokens === undefined && !model.alreadyApplied;
  const state = loading ? "loading" : model.alreadyApplied ? "applied" : model.blockedReasonKey ? "blocked" : "ready";
  // 접힌 동안(접히는 0.24초) 몸통은 적용 전 값에서 지금 값으로 바뀐 것을 보인다.
  const before = previous === null ? null : judgeSuggestion(envelope, viewerMemberId, previous, systemMode, null);
  const shown = before?.kind === "change" ? before : model;
  const { items } = shown;
  const hexOf = (item: AppearanceChangeItem, value: string | number) => (item.field === "accent" ? accentHex(value, appearance, mode, tokens ?? null) : null);
  const name = model.items
    .map((item) => {
      const value = valueText(item.proposedLabel);
      return NAMED_FIELDS.has(item.field) ? value : t("timeline.appearanceCard.fieldValue", { field: t(APPEARANCE_FIELD_LABEL_KEYS[item.field]), value });
    })
    .join(" · ");
  const lastValue = valueText(model.items[model.items.length - 1]!.proposedLabel);
  const lineHex = model.items.length === 1 ? hexOf(model.items[0]!, model.items[0]!.proposed) : null;
  const folded = applied ? (model.items.length === 1 ? "fit" : "full") : undefined;
  const actionable = patch !== null && (loading || model.canApply || trying !== null);
  const locked = loading || !model.canApply;

  const source: SuggestionTryOnSource = { key: sourceKey, suggestion: envelope, viewerMemberId: viewerMemberId ?? "", name };
  // 단추가 같은 자리에서 바뀌므로 두 번 누름의 둘째는 받지 않는다(「입어 보기」의 둘째가 「적용」이 되지 않게).
  const press = (run: () => void) => (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 1 || busy.current) return;
    refocus.current = document.activeElement === event.currentTarget;
    setFailure(null);
    run();
  };
  const apply = press(() => {
    busy.current = true;
    void applySuggestion(source, false).then((result) => {
      busy.current = false;
      if (result.ok) return;
      refocus.current = false;
      setFailure(result.messageKey);
    });
  });
  const stopKeyRepeat = (event: KeyboardEvent) => {
    if (event.repeat && event.key === "Enter") event.preventDefault();
  };

  const applyAction = { id: "apply", labelKey: "settings.thisSetting.apply", run: apply } as const;
  const quiet =
    phase === "trying"
      ? ({ id: "stop", labelKey: "settings.thisSetting.revert", run: press(endThemeTryOn) } as const)
      : phase === "applied"
        ? ({
            id: "undo",
            labelKey: "settings.thisSetting.revert",
            run: press(() => {
              if (undoLastAppliedTheme()) setNotice("reverted");
            }),
          } as const)
        : applyAction;
  const main =
    phase === "offer"
      ? ({
          id: "try-on",
          labelKey: "settings.thisSetting.tryOn",
          run: press(() => {
            if (patch !== null) startSuggestionTryOn(patch, source);
          }),
        } as const)
      : phase === "trying" && !locked
        ? applyAction
        : null;

  const justApplied = applied && revertible && notice === "applied";
  const using = t("timeline.appearanceCard.using", { name, josa: takesFinalForm(lastValue) ? "final" : "other" });
  // 까닭을 몸통이 이미 말하고 있으면(다른 창에서 놓은 내 사진) 같은 말을 두 번 하지 않는다.
  const failed = failure !== null && failure !== model.blockedReasonKey ? failure : null;
  const line = failed !== null
    ? t(failed)
    : trying !== null
      ? <TryingLine expiresAtMs={trying.expiresAtMs} />
      : applied
        ? justApplied
          ? t("attachments.themeCard.applied")
          : using
        : notice === "reverted"
          ? t("settings.thisSetting.reverted")
          : t(actionable ? COPY.deviceScope : COPY.readOnlyNote);

  return (
    <div className="ai-card mt-2">
      <div ref={fold} className="suggest-fold" data-folded={folded} {...{ [HOLD_BELOW_ATTRIBUTE]: patch !== null ? "" : undefined }}>
        <section
          aria-labelledby={headingId}
          className="suggest-fold-card overflow-hidden rounded-2xl card-edge bg-surface shadow-sm"
          data-testid="appearance-suggest"
          data-viewer="requester"
          data-command={model.commandId}
          data-state={state}
          data-phase={phase}
        >
          <div className="suggest-fold-body">
            <div className="suggest-fold-clip" data-testid="appearance-suggest-body">
              <div className="suggest-fold-content">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-2">
                  <SuggestingAgentFace memberId={authorMemberId} directory={directory} initial={[...envelope.agentName.trim()][0]?.toUpperCase() ?? ""} />
                  <h3 id={headingId} className="min-w-0 break-keep text-meta font-semibold text-agent">
                    {commandSuggestHead(t, envelope)}
                  </h3>
                </div>
                <div className="flex min-w-0 flex-col gap-2 px-3 py-3">
                  <p className="flex min-w-0 items-center gap-2 text-body font-semibold text-ink" data-testid="appearance-suggest-title">
                    <Palette className="size-4 shrink-0 text-icon" aria-hidden="true" />
                    <span className="min-w-0 break-keep">{t(model.titleKey)}</span>
                  </p>
                  <ul className="flex min-w-0 flex-col gap-2" data-testid="appearance-suggest-items">
                    {items.map((item) => (
                      <li key={item.field} className="flex min-w-0 flex-col gap-1 rounded-lg bg-sheet px-3 py-2 text-meta">
                        {items.length > 1 && <span className="break-keep font-medium text-ink-muted">{t(APPEARANCE_FIELD_LABEL_KEYS[item.field])}</span>}
                        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                          <Value
                            tag={t(revertible ? COPY.previous : COPY.current)}
                            label={item.currentLabel}
                            text={valueText(item.currentLabel)}
                            hex={hexOf(item, item.current)}
                            testId="appearance-suggest-current"
                          />
                          <ArrowRight className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
                          <Value
                            tag={t(revertible ? COPY.current : COPY.proposed)}
                            label={item.proposedLabel}
                            text={valueText(item.proposedLabel)}
                            hex={hexOf(item, item.proposed)}
                            testId="appearance-suggest-proposed"
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                  {loading ? (
                    <p role="status" className="break-keep text-meta text-ink-muted" data-testid="appearance-suggest-loading">
                      {t(COPY.loading)}
                    </p>
                  ) : model.alreadyApplied ? (
                    patch === null && (
                      <p className="flex items-center gap-1 break-keep text-meta font-medium text-ok" data-testid="appearance-suggest-already">
                        <Check className="size-4 shrink-0" aria-hidden="true" />
                        <span>{t(COPY.alreadyApplied)}</span>
                      </p>
                    )
                  ) : model.blockedReasonKey ? (
                    <p role="status" className="break-keep text-meta text-danger" data-testid="appearance-suggest-blocked">
                      {t(model.blockedReasonKey)}
                    </p>
                  ) : null}
                  {model.clamp && (
                    <p className="break-keep text-meta text-ink-muted" data-testid="appearance-suggest-clamp">
                      {t(model.clamp === "min" ? COPY.clampMin : COPY.clampMax)}
                    </p>
                  )}
                  {shown.sideEffects.map((effect) => (
                    <p key={effect.kind} className="break-keep text-meta text-ink-muted" data-testid="appearance-suggest-side-effect">
                      {effect.kind === "scheme"
                        ? t("timeline.appearanceCard.sideEffectScheme", { mode: t(effect.to === "dark" ? "settings.themeCard.modeDark" : "settings.themeCard.modeLight") })
                        : t(effect.kind === "theme" ? COPY.sideEffectTheme : COPY.sideEffectGlass)}
                    </p>
                  ))}
                </div>
              </div>
            </div>
          </div>
          <div
            ref={foot}
            onKeyDown={stopKeyRepeat}
            onFocus={() => {
              focusInside.current = true;
            }}
            // 다른 창으로 옮겨 가도 blur가 오지만 이 문서의 초점은 그대로다: 그때는 아직 이 카드의 것이다.
            onBlur={(event) => {
              focusInside.current = event.currentTarget.contains(document.activeElement);
            }}
            className={`suggest-fold-line flex min-w-0 items-center gap-2 border-t px-3 py-2 ${applied ? "border-transparent" : "border-line"}`}
            data-testid="appearance-suggest-foot"
          >
            {applied && (
              <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
                {justApplied ? <Check className="size-4 text-ok" /> : lineHex !== null ? <ColorDot hex={lineHex} /> : <Palette className="size-4 text-icon" />}
              </span>
            )}
            {/* 높이를 단추에 맡기지 않는다: 단추가 바뀌는 사이 줄이 낮아지면 WebKit이 바닥에 붙은 대화를 그만큼 올려 버린다. */}
            <div className={`suggest-fold-text grid min-w-0 grow content-center text-meta ${patch !== null ? "min-h-control" : ""} ${failed !== null ? "text-danger" : applied ? "font-semibold text-ink" : "text-ink-muted"}`}>
              <p
                role="status"
                aria-live={trying !== null ? "off" : undefined}
                className="col-start-1 row-start-1 break-keep"
                data-numeric={trying !== null ? "" : undefined}
                data-testid="appearance-suggest-device-note"
              >
                {line}
              </p>
              {/* 결과 한 줄이 쓰는 값으로 바뀔 때 「되돌리기」가 옆으로 밀리지 않게 그 자리를 미리 잡는다. */}
              {justApplied && (
                <span className="invisible col-start-1 row-start-1 break-keep" aria-hidden="true">
                  {using}
                </span>
              )}
            </div>
            {(phase === "applied" ? revertible : actionable) && (
              // 단추 두 자리는 상태가 바뀌어도 같은 요소다. 새 단추로 갈아 끼우면 WebKit이 새 요소를 넣기 전 높이로 한 번 배치해 바닥에
              // 붙은 대화를 그만큼 올려 버린다(실측 12~52px).
              <ButtonRow className="ml-auto shrink-0">
                <Button
                  key="quiet"
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="tap-target"
                  disabled={phase === "offer" && locked}
                  onClick={quiet.run}
                  data-testid={`appearance-suggest-${quiet.id}`}
                >
                  {t(quiet.labelKey)}
                </Button>
                {main !== null && (
                  <Button key="main" type="button" size="sm" className="tap-target" disabled={locked} onClick={main.run} data-testid={`appearance-suggest-${main.id}`}>
                    {t(main.labelKey)}
                  </Button>
                )}
              </ButtonRow>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
